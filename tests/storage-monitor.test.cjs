const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Journal, ProfileStore } = require('../storage.cjs');
const { SerialMonitor, encodeSend, monitorOptions } = require('../monitor.cjs');
const { SerialPortMock } = require('serialport');
const { config } = require('./helpers/fixtures.cjs');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-services-')); t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
test('profiles persist, serialize concurrent updates, export relative paths and reject malformed imports', async t => {
  const root = await workspace(t); const store = new ProfileStore(root);
  const firmware = path.join(root, 'firmware.bin');
  await Promise.all(['one', 'two'].map(name => store.save({ version: 1, name, config: config({ single: firmware }) })));
  assert.equal((await new ProfileStore(root).list()).length, 2);
  await store.save({ version: 1, name: 'one', config: config({ chip: 'esp32' }) });
  assert.equal((await store.list()).length, 2);
  const filename = path.join(root, 'export.json');
  await store.export({ version: 1, name: 'portable', config: config({ single: firmware }) }, filename);
  assert.equal(JSON.parse(await fs.readFile(filename)).config.single, 'firmware.bin');
  assert.equal((await store.import(filename)).config.single, firmware);
  await store.remove('two'); assert.equal((await store.list()).length, 2);
  await fs.writeFile(filename, JSON.stringify({ version: 9, name: 'invalid', config: config() }));
  await assert.rejects(store.import(filename), /version/);
  assert.throws(() => store.save({ version: 1, name: 'bad', config: config({ rows: [{ path: 'file', offset: '0x10001' }] }) }), /sector/);
});
test('journal saves complete ordered logs beyond renderer limits in text and JSONL', async t => {
  const root = await workspace(t); const journal = new Journal(root);
  for (let index = 0; index < 2100; index++) journal.append(`record ${index}`, index === 0 ? 'error' : 'info');
  const text = path.join(root, 'saved.txt'); await journal.export(text);
  const content = await fs.readFile(text, 'utf8'); assert.match(content, /record 0\n/); assert.match(content, /record 2099\n/);
  const jsonl = path.join(root, 'saved.jsonl'); await journal.export(jsonl, 'jsonl');
  assert.equal((await fs.readFile(jsonl, 'utf8')).trim().split('\n').length, 2100);
  await assert.rejects(journal.export(journal.filename), /distinct/);
});
test('journal reports disk errors rather than claiming a saved log', async t => {
  const root = await workspace(t); const filename = path.join(root, 'file'); await fs.writeFile(filename, 'not a directory');
  let failure; const journal = new Journal(filename, error => { failure = error; }); journal.append('cannot save');
  await assert.rejects(journal.flush()); assert.ok(failure);
});
const settings = { path: '/dev/MOCK', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' };
async function mockMonitor(t) {
  SerialPortMock.binding.reset(); SerialPortMock.binding.createPort('/dev/MOCK', { echo: true, record: true });
  const states = []; const records = []; const ports = [];
  const monitor = new SerialMonitor({ createPort: options => { const port = new SerialPortMock(options); ports.push(port); return port; },
    listPorts: () => SerialPortMock.list(), emit: value => states.push(value), record: (...args) => records.push(args), wait: async () => {} });
  t.after(() => monitor.stop()); return { monitor, states, records, ports };
}
test('monitor sends text/HEX and automatically closes and reopens around flashing', async t => {
  const { monitor, states, ports } = await mockMonitor(t); await monitor.start(settings);
  await monitor.write({ value: 'hello', ending: 'crlf' }); assert.equal(ports[0].port.recording.toString(), 'hello\r\n');
  await monitor.withReleased(async () => {
    assert.equal(ports[0].isOpen, false);
    await assert.rejects(monitor.write({ value: 'blocked', ending: 'none' }), /Connect/);
  });
  assert.equal(ports[1].isOpen, true); assert.ok(states.some(state => state.status === 'paused'));
  await monitor.write({ value: '00 A0 FF', hex: true, ending: 'none' }); assert.deepEqual(ports[1].port.recording, Buffer.from([0, 160, 255]));
});
test('monitor resumes after a failed operation and remains stopped when requested', async t => {
  const { monitor } = await mockMonitor(t); await monitor.start(settings);
  await assert.rejects(monitor.withReleased(async () => { throw new Error('flash failed'); }), /flash failed/);
  assert.ok(monitor.port.isOpen);
  await monitor.withReleased(async () => { await monitor.stop(); }); assert.equal(monitor.port, null); assert.equal(monitor.desired, null);
});
test('monitor handles disconnect and failed reconnection without masking operation result', async t => {
  const { monitor, states } = await mockMonitor(t); await monitor.start(settings);
  await monitor.withReleased(async () => { monitor.listPorts = async () => []; });
  assert.ok(states.some(state => state.status === 'error' && state.message.includes('Reconnect failed')));
});
test('monitor rejects malformed serial messages and settings', () => {
  assert.deepEqual(encodeSend('01 ff', true), Buffer.from([1, 255]));
  assert.throws(() => encodeSend('F', true), /HEX/);
  assert.throws(() => encodeSend('ok', false, 'invalid'), /Invalid/);
  assert.throws(() => monitorOptions({ ...settings, baudRate: -1 }), /Invalid/);
});

test('disconnect requested during monitor reconnect never reopens the port', async t => {
  const { monitor, states } = await mockMonitor(t); await monitor.start(settings);
  monitor.wait = async () => { await monitor.stop(); };
  await monitor.withReleased(async () => {});
  assert.equal(monitor.port, null); assert.equal(monitor.desired, null);
  assert.equal(states.at(-1).status, 'disconnected');
});
