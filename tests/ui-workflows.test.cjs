const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { JSDOM } = require('jsdom');
const { SerialPortMock } = require('serialport');
const { Operations } = require('../operations.cjs');
const { Journal, ProfileStore } = require('../storage.cjs');
const { SerialMonitor } = require('../monitor.cjs');
const { chips, bauds, supportedSettings } = require('../engine.cjs');
const { diagnose } = require('../telemetry.cjs');
const { merged, table, image, hexRecord } = require('./helpers/fixtures.cjs');
const { FirmwarePicker } = require('../firmware-picker.cjs');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(callback) {
  for (let attempt = 0; attempt < 150; attempt++) { if (callback()) return; await wait(10); }
  assert.ok(callback(), 'UI condition did not become true');
}
async function setup(t, bad = false, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-dom-'));
  const filename = path.join(root, 'firmware.bin'); await fs.writeFile(filename, bad ? Buffer.alloc(0x11000) : merged());
  const dom = new JSDOM(await fs.readFile(path.join(__dirname, '../ui/index.html'), 'utf8'), { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://studio.test/' });
  const window = dom.window; const get = id => window.document.getElementById(id);
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.confirm = () => true;
  const errors = []; window.addEventListener('error', event => errors.push(event.error));
  let receive; const emit = event => receive?.(event); let writes = 0; let copied = '';
  const journal = new Journal(path.join(root, 'logs'));
  const profiles = new ProfileStore(root);
  let selectedFile = filename;
  const pickerCalls = [];
  const picker = new FirmwarePicker({ showOpenDialog: async (parent, settings) => {
    pickerCalls.push(settings);
    return options.cancelPick ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [selectedFile] };
  } });
  const listPorts = async () => [{ path: '/dev/mock', serialNumber: 'TEST001' }];
  const record = (line, level, source) => emit({ type: 'line', line, entry: journal.append(line, level, source) });
  SerialPortMock.binding.reset(); SerialPortMock.binding.createPort('/dev/mock', { echo: true, record: true });
  const monitor = new SerialMonitor({ createPort: options => new SerialPortMock(options), listPorts, record,
    emit: event => emit({ type: 'monitor', event }), wait: async () => {} });
  const operations = new Operations({ listPorts, tempRoot: root, send: emit,
    tool: async (args, session) => {
      session.signal.throwIfAborted();
      if (args.includes('flash-id')) {
        session.emit('Chip type: ESP32-D0WD (revision v1.0)'); session.emit('MAC: aa:bb:cc:dd:ee:01'); session.emit('Detected flash size: 4MB');
      } else if (args.includes('read-flash')) await fs.writeFile(args.at(-1), table());
      else if (args.includes('write-flash')) {
        writes++;
        session.emit('Writing at 0x00000000 50.0%');
        session.emit(`Wrote ${merged().length} bytes`); session.emit('Hash of data verified.');
      } else throw new Error('Unexpected command');
    } });
  async function run(kind, callback) {
    emit({ type: 'start', kind }); const controller = new AbortController(); let verification = 0;
    const session = { signal: controller.signal, emit: line => { if (/Hash of data verified/.test(line)) verification++; record(line); } };
    try { await monitor.withReleased(() => callback(session)); emit({ type: 'finish', kind, status: 'ok', seconds: 1, verification }); }
    catch (error) { record(error.message, 'error'); emit({ type: 'finish', kind, status: 'error', seconds: 1, verification, diagnostic: diagnose(error.message) }); }
  }
  window.studio = {
    config: async () => ({ chips, bauds, settings: supportedSettings, engine: true, version: '1.1.0', journal: journal.filename }),
    ports: async () => { if (options.portsFail) throw new Error('port scan failed'); return listPorts(); },
    onSession: callback => { receive = callback; },
    pick: mode => picker.pick(null, mode),
    selectFirmware: (file, mode) => picker.select(file.diskPath, mode),
    selectFirmwarePath: (filename, mode) => picker.select(filename, mode),
    profiles: () => { if (options.profilesFail) throw new Error('profile database unreadable'); return profiles.list(); }, saveProfile: profile => profiles.save(profile), deleteProfile: name => profiles.remove(name),
    exportProfile: profile => profiles.export(profile, path.join(root, 'profile.json')),
    importProfile: () => profiles.import(path.join(root, 'profile.json')),
    prepare: input => run('prepare', session => operations.prepare(input, session)),
    flashDirect: input => run('flash', session => operations.flashDirect(input, session)),
    flash: id => run('flash', session => operations.flash(id, session)), discardPlan: () => operations.discard(),
    identify: input => run('identify', session => operations.identify(input, session)),
    saveLog: () => journal.export(path.join(root, 'saved.txt')), copy: async content => { copied = content; },
    monitorStart: input => monitor.start(input), monitorStop: () => monitor.stop(), monitorSend: input => monitor.write(input),
  };
  window.eval(await fs.readFile(path.join(__dirname, '../ui/studio.js'), 'utf8'));
  get('firmware-file').addEventListener('click', () => {
    if (options.cancelPick) return;
    Object.defineProperty(get('firmware-file'), 'files', { configurable: true, value: [{ name: path.basename(selectedFile), diskPath: selectedFile }] });
    get('firmware-file').dispatchEvent(new window.Event('change'));
  });
  t.after(async () => { receive = null; await monitor.stop(); dom.window.close(); await operations.discard(); await journal.flush(); await fs.rm(root, { recursive: true, force: true }); assert.deepEqual(errors, []); });
  await until(() => get('engine-status').textContent.includes('APP') && get('profile-save').disabled === false);
  await until(() => options.portsFail ? get('port-status').textContent === 'Port scan failed' : get('ports').options.length > 1);
  get('ports').value = '/dev/mock'; get('ports').dispatchEvent(new window.Event('change'));
  const change = (id, value) => { get(id).value = value; get(id).dispatchEvent(new window.Event('input')); get(id).dispatchEvent(new window.Event('change')); };
  return { window, get, change, root, journal, operations, pickerCalls, selectFile: value => { selectedFile = value; }, writes: () => writes, copied: () => copied };
}
test('renderer and real services prepare, review and flash with serial handoff', async t => {
  const { get, change, writes } = await setup(t);
  get('monitor-connect').click(); await until(() => get('monitor-state').textContent === 'CONNECTED');
  get('browse').click(); await until(() => !get('flash').disabled);
  change('flash-mode', 'dio'); get('flash').click();
  await until(() => get('flash-plan').open && get('cancel').disabled);
  assert.equal(writes(), 0); assert.equal(get('plan-confirm').disabled, true);
  assert.match(get('plan-settings').textContent, /Mode dio/); assert.match(get('plan-warnings').textContent, /nvs/);
  get('plan-ack').click(); assert.equal(get('plan-confirm').disabled, false); get('plan-confirm').click();
  await until(() => get('status').textContent.startsWith('Flash complete'));
  assert.equal(writes(), 1); assert.equal(get('monitor-state').textContent, 'CONNECTED');
  assert.match(get('progress-stats').textContent, /Overall 100.0%/);
  get('serial-message').value = 'hello'; get('serial-submit').click();
  await until(() => get('serial-output').textContent.includes('hello'));
  change('monitor-view', 'hex'); assert.match(get('serial-output').textContent, /68 65 6C 6C 6F/);
});

test('direct Flash validates and writes once without a review dialog, with monitor handoff', async t => {
  const { get, writes } = await setup(t);
  assert.equal(get('flash-direct').disabled, true);
  assert.match(get('flash-readiness').textContent, /Choose firmware/);
  get('monitor-connect').click(); await until(() => get('monitor-state').textContent === 'CONNECTED');
  get('browse').click(); await until(() => !get('flash-direct').disabled);
  assert.equal(get('summary-file').textContent, 'firmware.bin');
  assert.equal(get('summary-port').textContent, '/dev/mock');
  get('flash-direct').click(); get('flash-direct').click();
  await until(() => get('status').textContent.startsWith('Flash complete') && !get('flash-direct').disabled);
  assert.equal(writes(), 1);
  assert.equal(get('flash-plan').open, false);
  assert.equal(get('monitor-state').textContent, 'CONNECTED');
  assert.equal(get('flash-direct').textContent, 'Flash');
});

test('direct Flash rejects malformed firmware and restores controls for retry', async t => {
  const { get, writes } = await setup(t, true);
  get('browse').click(); await until(() => !get('flash-direct').disabled);
  get('flash-direct').click();
  await until(() => get('status').textContent.includes('Operation failed') && !get('flash-direct').disabled);
  assert.equal(writes(), 0); assert.equal(get('flash-plan').open, false);
  assert.equal(get('diagnostic').hidden, false);
});

test('drop selects firmware, rejects multiple files, and Remove resets readiness', async t => {
  const { get, window, root, change } = await setup(t);
  const drop = files => {
    const event = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files } });
    get('firmware-drop').dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  };
  drop([{ diskPath: path.join(root, 'firmware.bin') }]);
  await until(() => !get('flash-direct').disabled);
  assert.equal(get('browse').textContent, 'Change…');
  change('baud', '460800'); assert.match(get('summary-settings').textContent, /460800/);
  drop([{ diskPath: 'one' }, { diskPath: 'two' }]);
  await until(() => get('status').textContent.includes('Drop one BIN or HEX') && !get('clear-file').disabled);
  assert.equal(get('file-name').textContent, 'firmware.bin');
  get('clear-file').click();
  assert.equal(get('flash-direct').disabled, true);
  assert.equal(get('flash').disabled, true);
  assert.equal(get('clear-file').hidden, true);
  assert.equal(get('browse').textContent, 'Browse…');
  assert.match(get('flash-readiness').textContent, /Choose firmware/);
});

test('Browse accepts HEX from default mode and prepares/reviews/writes its embedded addresses', async t => {
  const { get, root, writes, selectFile, pickerCalls } = await setup(t);
  const filename = path.join(root, 'firmware.HEX');
  const app = image(); const lines = [hexRecord(0, 4, Buffer.from([0, 1]))];
  for (let at = 0; at < app.length; at += 16) lines.push(hexRecord(at, 0, app.subarray(at, at + 16)));
  lines.push(':00000001FF'); await fs.writeFile(filename, lines.join('\r\n')); selectFile(filename);
  get('browse').click(); await until(() => !get('flash').disabled);
  assert.equal(get('file-name').textContent, 'firmware.HEX');
  assert.equal(pickerCalls.length, 0); // primary Browse uses the file input, not the IPC dialog
  assert.equal(get('single-mode').ownerDocument.querySelector('[data-mode=hex]').getAttribute('aria-pressed'), 'true');
  get('flash').click(); await until(() => get('flash-plan').open && get('cancel').disabled);
  assert.match(get('plan-regions').textContent, /0x10000/); assert.equal(writes(), 0);
  get('plan-ack').click(); get('plan-confirm').click(); await until(() => get('status').textContent.startsWith('Flash complete'));
  assert.equal(writes(), 1);
});
test('firmware browsing remains available when USB scanning and profile loading fail', async t => {
  const { get } = await setup(t, false, { portsFail: true, profilesFail: true });
  assert.ok(get('chip').options.length > 1); assert.equal(get('browse').disabled, false);
  get('browse').click(); await until(() => get('file-name').textContent === 'firmware.bin' && !get('browse').disabled);
  assert.equal(get('flash').disabled, true);
});
test('cancelling firmware selection keeps the UI usable and its current file intact', async t => {
  const { get } = await setup(t, false, { cancelPick: true });
  get('browse').click(); await until(() => !get('browse').disabled);
  assert.equal(get('file-name').textContent, 'No file selected');
  get('browse').click(); await until(() => !get('browse').disabled);
});
test('direct file paths and the alternate system dialog both select HEX without a device', async t => {
  const { get, root, pickerCalls, selectFile } = await setup(t, false, { portsFail: true });
  const filename = path.join(root, 'selected.HEX'); await fs.writeFile(filename, ':00000001FF\n');
  get('firmware-path').value = '"' + filename + '"'; get('load-path').click();
  await until(() => get('file-name').textContent === 'selected.HEX' && !get('browse').disabled);
  selectFile(filename); get('browse-system').click();
  await until(() => pickerCalls.length === 1 && !get('browse-system').disabled);
  assert.equal(get('file-name').textContent, 'selected.HEX');
  get('firmware-path').value = 'relative.hex'; get('load-path').click();
  await until(() => get('status').textContent.includes('full absolute path'));
  assert.equal(get('browse').disabled, false);
});
test('renderer profiles restore settings and export/import relative firmware paths', async t => {
  const { get, change, root } = await setup(t);
  get('browse').click(); await until(() => !get('flash').disabled);
  change('flash-mode', 'dio'); get('profile-save').click(); get('profile-name').value = 'Bench';
  get('profile-form').dispatchEvent(new (get('profile-form').ownerDocument.defaultView.Event)('submit', { cancelable: true }));
  await until(() => get('profiles').value === 'Bench' && !get('profile-export').disabled);
  get('profile-export').click(); await until(() => !get('profile-export').disabled);
  const data = JSON.parse(await fs.readFile(path.join(root, 'profile.json'))); assert.equal(data.config.single, 'firmware.bin');
  change('chip', 'esp32c3'); change('flash-mode', 'qio'); get('profile-load').click(); await until(() => !get('profile-load').disabled);
  assert.equal(get('chip').value, 'auto'); assert.equal(get('flash-mode').value, 'dio');
  get('profile-import').click(); await until(() => !get('profile-import').disabled); assert.equal(get('profiles').value, 'Bench');
});
test('renderer log filters and clearing preserve the complete disk journal', async t => {
  const { get, change, journal, root, copied } = await setup(t);
  journal.append('earlier saved record'); get('identify').click(); await until(() => get('status').textContent === 'Device identified');
  change('log-search', 'Detected flash size'); assert.match(get('log').textContent, /4MB/); assert.doesNotMatch(get('log').textContent, /Chip type/);
  get('copy-log').click(); await until(() => copied().includes('4MB'));
  get('clear-log').click(); assert.equal(get('log').textContent, ''); get('save-log').click();
  await journal.flush();
  await until(() => !get('save-log').disabled); await wait(40);
  const saved = await fs.readFile(path.join(root, 'saved.txt'), 'utf8'); assert.match(saved, /earlier saved record/); assert.match(saved, /Chip type/);
});
test('renderer blocks malformed firmware and canceling a reviewed plan never writes', async t => {
  const ctx = await setup(t, true); const { get, writes } = ctx;
  get('browse').click(); await until(() => !get('flash').disabled); get('flash').click();
  await until(() => get('status').textContent.includes('Operation failed'));
  assert.equal(get('diagnostic').hidden, false); assert.equal(get('flash-plan').open, false); assert.equal(writes(), 0);
  await fs.writeFile(path.join(ctx.root, 'firmware.bin'), merged()); get('flash').click();
  await until(() => get('flash-plan').open && get('cancel').disabled); get('plan-close').click();
  await until(() => !get('flash-plan').open); assert.equal(writes(), 0); assert.equal(get('flash').disabled, false);
});
