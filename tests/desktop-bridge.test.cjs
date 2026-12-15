const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { config, image, table, hexRecord } = require('./helpers/fixtures.cjs');

test('production desktop bridge selects HEX, survives serial metadata failure, and completes reviewed programming', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-bridge-'));
  const source = path.resolve(__dirname, '..'); const filename = path.join(root, 'firmware.HEX');
  const appImage = image(); const lines = [hexRecord(0, 4, Buffer.from([0, 1]))];
  for (let at = 0; at < appImage.length; at += 16) lines.push(hexRecord(at, 0, appImage.subarray(at, at + 16)));
  lines.push(':00000001FF'); await fs.writeFile(filename, lines.join('\n'));
  const handlers = new Map(); const events = []; const dialogs = []; const engineCalls = [];
  let browser; let ready;
  const app = new EventEmitter(); Object.assign(app, { isPackaged: false, requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(resolve => { ready = resolve; }), getVersion: () => '1.1.0', getPath: () => root, quit() {} });
  class Window extends EventEmitter {
    constructor() {
      super(); browser = this; this.destroyed = false;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { setWindowOpenHandler() {}, send: (_channel, event) => events.push(event) });
    }
    loadFile(file) { this.webContents.mainFrame = { url: pathToFileURL(file).href }; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    close() { let prevented = false; this.emit('close', { preventDefault() { prevented = true; } }); if (!prevented) { this.destroyed = true; this.emit('closed'); } }
    show() {} focus() {} isMinimized() { return false; }
  }
  const electron = { app, BrowserWindow: Window, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { buildFromTemplate: value => value, setApplicationMenu() {} }, clipboard: { writeText() {} },
    dialog: { showOpenDialog: async (window, options) => { dialogs.push({ window, options }); return { canceled: false, filePaths: [filename] }; }, showMessageBoxSync: () => 1 } };
  const requireSource = createRequire(path.join(source, 'main.cjs'));
  const engine = { ...requireSource('./engine.cjs'), ports: async () => [{ path: '/dev/mock' }],
    runEngine: async (_executable, args, session) => {
      engineCalls.push(args);
      if (args.includes('flash-id')) {
        session.emit('Chip type: ESP32-D0WD (revision v1.0)'); session.emit('MAC: aa:bb:cc:dd:ee:01'); session.emit('Detected flash size: 4MB');
      } else if (args.includes('read-flash')) await fs.writeFile(args.at(-1), table());
      else if (args.includes('write-flash')) { session.emit('Writing at 0x00010000 100.0%'); session.emit(`Wrote ${appImage.length} bytes`); session.emit('Hash of data verified.'); }
      else throw new Error('Unexpected command');
    } };
  const requireMain = name => {
    if (name === 'electron') return electron;
    if (name === 'serialport') throw new Error('simulated missing native serial binding');
    if (name === './engine.cjs') return engine;
    if (name === 'node:fs/promises') return { ...fs, access: async (...args) => String(args[0]).includes('flash-engine') ? undefined : fs.access(...args) };
    return requireSource(name);
  };
  const wrapper = vm.runInThisContext(`(function(require,__dirname){${await fs.readFile(path.join(source, 'main.cjs'), 'utf8')}\n})`, { filename: path.join(source, 'main.cjs') });
  wrapper(requireMain, source); ready(); await new Promise(resolve => setImmediate(resolve));
  t.after(async () => {
    browser.close();
    for (let index = 0; index < 100 && !browser.destroyed; index++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(browser.destroyed); await fs.rm(root, { recursive: true, force: true });
  });
  const invoke = (channel, ...args) => handlers.get(channel)({ sender: browser.webContents, senderFrame: browser.webContents.mainFrame }, ...args);
  assert.equal((await invoke('studio:config')).version, '1.1.0');
  assert.deepEqual(await invoke('studio:ports'), [{ path: '/dev/mock' }]);
  const picked = await invoke('studio:pick', 'merged'); assert.equal(picked.mode, 'hex');
  assert.equal(dialogs[0].window, browser); assert.deepEqual(dialogs[0].options.filters[0].extensions, ['bin', 'hex']);
  let exposed;
  const preloadRequire = name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } },
      webUtils: { getPathForFile: file => file.diskPath }, ipcRenderer: { invoke, on() {} } };
  };
  vm.runInNewContext(await fs.readFile(path.join(source, 'preload.cjs'), 'utf8'), { require: preloadRequire });
  assert.equal((await exposed.selectFirmware({ diskPath: filename }, 'merged')).mode, 'hex');
  await assert.rejects(exposed.selectFirmware({ diskPath: '' }, 'merged'), /absolute path/);
  await exposed.prepare(config({ mode: 'hex', single: filename }));
  const plan = events.find(event => event.type === 'plan').plan;
  assert.equal(engineCalls.filter(args => args.includes('write-flash')).length, 0);
  await exposed.flash(plan.id);
  assert.equal(engineCalls.filter(args => args.includes('write-flash')).length, 1);
  assert.ok(events.some(event => event.type === 'finish' && event.kind === 'flash' && event.status === 'ok'));
  events.length = 0;
  await exposed.flashDirect(config({ mode: 'hex', single: filename }));
  assert.equal(engineCalls.filter(args => args.includes('write-flash')).length, 2);
  assert.equal(events.some(event => event.type === 'plan'), false);
  assert.ok(events.some(event => event.type === 'finish' && event.kind === 'flash' && event.status === 'ok'));
  assert.throws(() => handlers.get('studio:flash-direct')({ sender: {}, senderFrame: browser.webContents.mainFrame }, {}), /originate/);
  assert.throws(() => handlers.get('studio:pick')({ sender: {}, senderFrame: browser.webContents.mainFrame }, 'merged'), /originate/);
});
