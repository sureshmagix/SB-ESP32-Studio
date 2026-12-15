// Launches the production main/preload/renderer and real services. Only USB and
// esptool IO and native file pickers are replaced; no device is programmed.
const { app, dialog } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const { SerialPortMock } = require('serialport');
const { merged, table, image, hexRecord } = require('./fixtures.cjs');
const { setTimeout: delay } = require('node:timers/promises');
const root = process.env.SB_TEST_DATA;
if (!root) throw new Error('Test directory required');
app.setPath('userData', root);
SerialPortMock.binding.reset();
SerialPortMock.binding.createPort('/dev/mock', { echo: true, record: true });
const load = Module._load;
class TestSerialPort extends SerialPortMock {
  static list() { return Promise.resolve([{ path: '/dev/mock', manufacturer: 'Simulated USB', serialNumber: 'TEST001', vendorId: 'test', productId: 'test' }]); }
}
Module._load = function (request, ...rest) {
  if (request === 'serialport') return { SerialPort: TestSerialPort };
  return load.call(this, request, ...rest);
};
const engine = require('../../engine.cjs');
engine.runEngine = async (executable, args, session) => {
  session.signal.throwIfAborted();
  if (args.includes('flash-id')) {
    session.emit('Chip type: ESP32-D0WDQ6 (revision v1.0)'); session.emit('MAC: aa:bb:cc:dd:ee:01'); session.emit('Detected flash size: 4MB');
  } else if (args.includes('read-flash')) await fs.writeFile(args.at(-1), table());
  else if (args.includes('write-flash')) {
    await fs.appendFile(path.join(root, 'writes.txt'), 'write\n');
    for (const percent of [0, 20, 50, 100]) { session.emit(`Writing at 0x00000000 ${percent}.0%`); await delay(60, undefined, { signal: session.signal }); }
    session.emit(`Wrote ${merged().length} bytes`); session.emit('Hash of data verified.'); session.emit('Hard resetting via RTS pin...');
  } else if (args.includes('merge-bin')) {
    await fs.writeFile(args[args.indexOf('-o') + 1], merged());
  } else throw new Error('Unexpected esptool command');
};
const access = fs.access;
fs.access = (filename, ...rest) => String(filename).includes('flash-engine') ? Promise.resolve() : access(filename, ...rest);
dialog.showOpenDialog = async (_window, options) => ({ canceled: false, filePaths: [path.join(root,
  options.title.includes('profile') ? 'project.esp32-profile.json' : 'release.bin')] });
dialog.showSaveDialog = async (_window, options) => ({ canceled: false, filePath: path.join(root, options.defaultPath) });
dialog.showMessageBoxSync = () => 1;
(async () => {
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'release.bin'), process.env.SB_TEST_BAD_FIRMWARE ? Buffer.alloc(0x11000) : merged());
  const application = image(); const lines = [hexRecord(0, 4, Buffer.from([0, 1]))];
  for (let at = 0; at < application.length; at += 16) lines.push(hexRecord(at, 0, application.subarray(at, at + 16)));
  lines.push(':00000001FF'); await fs.writeFile(path.join(root, 'release.HEX'), lines.join('\n'));
  require('../../main.cjs');
})().catch(error => { console.error(error); app.exit(1); });
