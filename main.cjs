const { app, BrowserWindow, dialog, ipcMain, Menu, clipboard } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const {
  chips, bauds, inspectFirmware, readManifest,
  flashOptions, firmwareArgs, sha256, runEngine, supportedSettings, ports,
} = require('./engine.cjs');
const { FirmwarePicker } = require('./firmware-picker.cjs');
const { SerialMonitor } = require('./monitor.cjs');
const { Journal, ProfileStore } = require('./storage.cjs');
const { Operations } = require('./operations.cjs');
const { FirmwareLibrary } = require('./library.cjs');
const { runExplainedTool } = require('./command-learning.cjs');
const { validateInput } = require('./preflight.cjs');
const { diagnose } = require('./telemetry.cjs');

const appPage = path.join(__dirname, 'ui', 'index.html');
const appURL = pathToFileURL(appPage).href;
const icon = path.join(__dirname, 'assets', 'icon.png');
const executableName = process.platform === 'win32' ? 'esptool.exe' : 'esptool';
const executable = app.isPackaged
  ? path.join(process.resourcesPath, 'flash-engine', executableName)
  : path.join(__dirname, 'vendor', process.platform, 'flash-engine', executableName);

let window;
let active;
let closeAfterOperation = false;
let monitor;
let operations;
let journal;
let profiles;
let library;
const firmwarePicker = new FirmwarePicker(dialog);
let SerialPort;
let portWarningReported = false;
const serialPort = () => SerialPort ??= require('serialport').SerialPort;
let allowClose = false;
const locks = app.requestSingleInstanceLock();
if (!locks) app.quit();

function buildWindow() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]));
  window = new BrowserWindow({
    title: 'SB ESP32 Flashing Studio',
    icon,
    width: 1220,
    height: 870,
    minWidth: 800,
    minHeight: 590,
    backgroundColor: '#0c1422',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => { window = null; });
  window.on('close', event => {
    if (allowClose) { allowClose = false; return; }
    event.preventDefault();
    if (!active) {
      monitor.stop().then(() => operations.discard()).then(() => journal.flush()).catch(error => {
        console.error(error.message);
      }).finally(() => { allowClose = true; window?.close(); });
      return;
    }
    if (active.completed) {
      closeAfterOperation = true;
      monitor.stop().catch(error => record(error.message, 'warning'));
      return;
    }
    if (closeAfterOperation) return;
    closeAfterOperation = confirmStop('Close when the operation stops?');
    if (closeAfterOperation) active?.controller.abort();
  });
  window.loadFile(appPage);
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.senderFrame?.url !== appURL || event.sender !== window?.webContents) {
      throw new Error('Request must originate from Flashing Studio.');
    }
    return listener(...args);
  });
}

function ask(message, detail, button) {
  return dialog.showMessageBoxSync(window, {
    type: 'warning', title: 'SB ESP32 Flashing Studio', message, detail,
    buttons: ['Cancel', button], defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
}

function confirmStop(message) {
  return ask(message, active?.kind === 'flash'
    ? 'The board may contain partially written firmware. You may need to reflash the full image.'
    : 'The current operation will end.', 'Stop operation');
}

function send(payload) {
  if (window && !window.isDestroyed()) window.webContents.send('studio:session', payload);
}

function record(line, level, source) {
  const entry = journal.append(line, level, source);
  send({ type: 'line', line, entry });
}

async function listPorts() {
  try {
    return (await serialPort().list()).map(port => ({ ...port,
      detail: [port.manufacturer, port.serialNumber].filter(Boolean).join(' · ') }));
  } catch (error) {
    if (!portWarningReported) {
      portWarningReported = true;
      record(`USB port metadata unavailable; using the system port list. ${error.message}`, 'warning');
    }
    return ports();
  }
}

function initialize() {
  journal = new Journal(path.join(app.getPath('userData'), 'logs'), error => {
    send({ type: 'journal-error', message: `Session journal cannot be saved: ${error.message}` });
  });
  profiles = new ProfileStore(app.getPath('userData'));
  library = new FirmwareLibrary(app.getPath('userData'));
  monitor = new SerialMonitor({ createPort: options => new (serialPort())(options), listPorts,
    emit: event => send({ type: 'monitor', event }), record });
  operations = new Operations({ tool, listPorts, tempRoot: app.getPath('temp'), send, verifySnapshot: (source, staged) => library.verifySnapshot(source, staged) });
  buildWindow();
}

async function runSession(kind, job) {
  if (active) throw new Error('Finish or cancel the current operation first.');
  const controller = new AbortController();
  const signal = controller.signal;
  const started = Date.now();
  active = { kind, controller, completed: false };
  closeAfterOperation = false;
  send({ type: 'start', kind });
  record(`── ${kind.toUpperCase()} ──`);
  let verification = 0;
  const recent = [];
  const emit = line => {
    if (/hash of data verified/i.test(line)) verification += 1;
    recent.push(line);
    if (recent.length > 40) recent.shift();
    record(line);
  };
  try {
    const execute = async () => {
      await job({ signal, emit });
      signal.throwIfAborted();
      active.completed = true;
    };
    if (['identify', 'prepare', 'flash'].includes(kind)) await monitor.withReleased(execute);
    else await execute();
    record(`${kind}: complete (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    send({ type: 'finish', kind, status: 'ok', verification, seconds: (Date.now() - started) / 1000 });
  } catch (error) {
    const status = signal.aborted ? 'cancelled' : 'error';
    if (kind === 'prepare') await operations.discard().catch(cleanup => emit(`Temporary plan cleanup failed: ${cleanup.message}`));
    if (!signal.aborted) emit(error.message);
    const diagnostic = signal.aborted ? null : diagnose([error.message, ...recent].join('\n'));
    record(`${kind}: ${status} (${((Date.now() - started) / 1000).toFixed(1)} s)`, status === 'error' ? 'error' : 'info');
    send({ type: 'finish', kind, status, diagnostic, verification, seconds: (Date.now() - started) / 1000 });
  } finally {
    active = null;
    if (closeAfterOperation) {
      closeAfterOperation = false;
      window?.close();
    }
  }
}

async function ensureEngine() {
  try {
    await fs.access(executable, require('node:fs').constants.X_OK);
  } catch {
    throw new Error('Flashing engine unavailable. Re-extract the app, or run npm run prepare:engine from source.');
  }
}

async function tool(args, session) {
  await ensureEngine();
  await runExplainedTool(args, session, (actualArgs, wrappedSession) => runEngine(executable, actualArgs, wrappedSession), send);
}

handle('studio:config', async () => {
  const available = await fs.access(executable).then(() => true, () => false);
  return { chips, bauds, settings: supportedSettings, engine: available, version: app.getVersion(), journal: journal.filename };
});
const ota = require('./ota.cjs');
handle('studio:library-list', () => library.list());
handle('studio:library-import', async mode => {
  if (active) throw new Error('Finish the current operation first.');
  const file = await firmwarePicker.pick(window, mode);
  return file ? library.import(file.path, file.mode) : null;
});
handle('studio:library-select', id => library.select(id));
handle('studio:library-remove', id => {
  if (active) throw new Error('Finish the current operation first.');
  return library.remove(id);
});
const { discover } = require('./discovery.cjs');
let discoveryPending = false;
handle('studio:discover', async () => {
  if (discoveryPending) throw new Error('Discovery is already running.');
  discoveryPending = true;
  try { return await discover(); } finally { discoveryPending = false; }
});
handle('studio:ota-bin', async () => {
  const file = await firmwarePicker.pick(window, 'addressed');
  return file && ota.inspectApp(await fs.readFile(file.path));
});
handle('studio:ota-preview', input => {
  const { endpoint, options } = ota.buildRequest(input);
  return [options.method + ' ' + endpoint, 'Content-Type: application/json',
    ...(input.token ? ['Authorization: Bearer [hidden]'] : []), '', options.body].join('\n');
});
handle('studio:ota-status', (input, id) => ota.status(input, id));
handle('studio:device-info', input => ota.deviceInfo(input));
let otaPending = false;
handle('studio:ota-send', async input => {
  if (active || otaPending) throw new Error('Another request is running.');
  otaPending = true;
  try {
    const result = await ota.trigger(input);
    record('OTA POST · HTTP ' + result.status);
    return result;
  } finally { otaPending = false; }
});

handle('studio:ports', () => listPorts());
handle('studio:pick', async mode => {
  if (active) throw new Error('Finish the current operation before browsing firmware.');
  return firmwarePicker.pick(window, mode);
});
handle('studio:select-file', (filename, mode) => {
  if (active) throw new Error('Finish the current operation before selecting firmware.');
  return firmwarePicker.select(filename, mode);
});
handle('studio:manifest', async () => {
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose flasher_args.json', properties: ['openFile'],
    filters: [{ name: 'ESP-IDF manifest', extensions: ['json'] }],
  });
  return result.canceled ? null : readManifest(result.filePaths[0]);
});

handle('studio:identify', input => runSession('identify', session => operations.identify(validateInput(input), session)));
handle('studio:prepare', input => runSession('prepare', session => operations.prepare(input, session)));
handle('studio:flash', id => runSession('flash', session => operations.flash(id, session)));
handle('studio:flash-direct', input => runSession('flash', session => operations.flashDirect(input, session)));
handle('studio:discard-plan', () => { if (active) throw new Error('Wait for the current operation.'); return operations.discard(); });

handle('studio:export', input => runSession('export', async session => {
  await ensureEngine();
  if (!chips.includes(input.chip) || input.chip === 'auto') throw new Error('Select the exact ESP32 chip to export.');
  const images = await inspectFirmware('addressed', '', input.rows);
  const options = flashOptions(input.settings, true);
  if (!ask('Export the listed flash regions?', 'For a blank device, include the bootloader, partition table, app and any additional regions required by the build.', 'Choose destination')) {
    active.controller.abort();
    return;
  }
  const result = await dialog.showSaveDialog(window, {
    title: 'Export flashable firmware', defaultPath: 'release.bin',
    filters: [{ name: 'Merged BIN', extensions: ['bin'] }, { name: 'Intel HEX', extensions: ['hex'] }],
  });
  if (result.canceled) {
    active.controller.abort();
    return;
  }
  const output = result.filePath;
  const extension = path.extname(output).toLowerCase();
  if (!['.bin', '.hex'].includes(extension)) throw new Error('Save as .bin or .hex.');
  const existing = await fs.realpath(output).catch(error => {
    if (error.code === 'ENOENT') return output;
    throw error;
  });
  const matches = value => process.platform === 'linux' ? value : value.toLowerCase();
  if (images.some(image => matches(image.path) === matches(existing))) throw new Error('Choose a destination distinct from the inputs.');
  const temp = await fs.mkdtemp(path.join(path.dirname(output), '.sb-export-'));
  try {
    const staged = path.join(temp, path.basename(output));
    const format = extension === '.hex' ? 'hex' : 'raw';
    await tool(['--chip', input.chip, 'merge-bin', '--format', format, '-o', staged,
      ...options, ...firmwareArgs(images)], session);
    const hash = await sha256(staged, session.signal);
    session.signal.throwIfAborted();
    await fs.rename(staged, output);
    session.emit(`Exported ${output}`);
    session.emit(`SHA-256  ${hash}`);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}));

handle('studio:demo', () => runSession('demo', async ({ emit, signal }) => {
  emit('Simulation only. No serial port will be opened.');
  await delay(650, undefined, { signal });
  for (let percent = 0; percent <= 100; percent += 4) {
    emit(`Writing at 0x00001000 [demo] ${percent.toFixed(1)}%`);
    await delay(85, undefined, { signal });
  }
  emit('Wrote simulated image.');
  await delay(500, undefined, { signal });
  emit('Hash of data verified.');
  await delay(420, undefined, { signal });
  emit('Hard resetting simulated device.');
  await delay(350, undefined, { signal });
}));

handle('studio:cancel', () => {
  if (active && !active.completed && (active.kind !== 'flash' || confirmStop('Stop this flash?'))) active?.controller.abort();
});
handle('studio:save-log', async () => {
  const result = await dialog.showSaveDialog(window, {
    title: 'Save session log', defaultPath: 'sb-esp32-session.txt',
    filters: [{ name: 'Text log', extensions: ['txt'] }, { name: 'Structured log', extensions: ['jsonl'] }],
  });
  if (!result.canceled) await journal.export(result.filePath, path.extname(result.filePath) === '.jsonl' ? 'jsonl' : 'text');
});
handle('studio:copy', content => {
  if (typeof content !== 'string' || content.length > 5_000_000) throw new Error('Invalid clipboard content.');
  clipboard.writeText(content);
});
handle('studio:profiles', () => profiles.list());
handle('studio:save-profile', profile => profiles.save(profile));
handle('studio:delete-profile', name => profiles.remove(name));
handle('studio:import-profile', async () => {
  const result = await dialog.showOpenDialog(window, { title: 'Import project profile', properties: ['openFile'], filters: [{ name: 'Project profile', extensions: ['json'] }] });
  if (result.canceled) return null;
  const profile = await profiles.import(result.filePaths[0]);
  record(`Imported project profile: ${profile.name}`);
  return profile;
});
handle('studio:export-profile', async profile => {
  const result = await dialog.showSaveDialog(window, { title: 'Export project profile', defaultPath: 'project.esp32-profile.json', filters: [{ name: 'Project profile', extensions: ['json'] }] });
  if (!result.canceled) await profiles.export(profile, result.filePath);
});
handle('studio:monitor-start', options => {
  if (active) throw new Error('Wait for the current device operation.');
  return monitor.start(options);
});
handle('studio:monitor-stop', () => monitor.stop());
handle('studio:monitor-send', input => monitor.write(input));

if (locks) {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(initialize);
  app.on('activate', () => { if (!window) buildWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    if (active) {
      event.preventDefault();
      window?.close();
    }
  });
}
