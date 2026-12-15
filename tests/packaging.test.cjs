const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { image } = require('./helpers/fixtures.cjs');
const os = require('node:os');

test('native serial dependency loads and ships x64 prebuilds for supported packages', async () => {
  const { SerialPort } = require('serialport');
  assert.equal(typeof SerialPort.list, 'function');
  const binding = path.dirname(require.resolve('@serialport/bindings-cpp/package.json'));
  for (const target of ['darwin-x64+arm64', 'linux-x64', 'win32-x64']) {
    assert.ok((await fs.readdir(path.join(binding, 'prebuilds', target))).some(file => file.endsWith('.node')));
  }
});
test('bundled esptool recognizes generated ESP firmware and its digest', async t => {
  const executable = path.join(__dirname, '..', 'vendor', process.platform, 'flash-engine', process.platform === 'win32' ? 'esptool.exe' : 'esptool');
  if (!await fs.access(executable).then(() => true, () => false)) { t.skip('Run npm run prepare:engine to include the native engine smoke check'); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-engine-real-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'app.bin'); await fs.writeFile(filename, image());
  const { stdout } = await promisify(execFile)(executable, ['image-info', filename], { timeout: 10000, windowsHide: true });
  assert.match(stdout, /ESP32/i); assert.match(stdout, /Checksum.*valid/i); assert.match(stdout, /Validation Hash.*valid/i);
});

test('real esptool HEX export roundtrips through file inspection and preflight', async t => {
  const executable = path.join(__dirname, '..', 'vendor', process.platform, 'flash-engine', process.platform === 'win32' ? 'esptool.exe' : 'esptool');
  if (!await fs.access(executable).then(() => true, () => false)) { t.skip('Prepare the native engine first'); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-hex-roundtrip-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fixtures = require('./helpers/fixtures.cjs');
  for (const [name, data] of [['boot.bin', image()], ['partitions.bin', fixtures.table()], ['app.bin', image()]]) await fs.writeFile(path.join(root, name), data);
  const filename = path.join(root, 'release.HEX');
  await promisify(execFile)(executable, ['--chip', 'esp32', 'merge-bin', '--format', 'hex', '-o', filename,
    '0x1000', path.join(root, 'boot.bin'), '0x8000', path.join(root, 'partitions.bin'), '0x10000', path.join(root, 'app.bin')], { timeout: 10000, windowsHide: true });
  const files = await require('../engine.cjs').inspectFirmware('hex', filename, []);
  const { loadRegions, buildPlan } = require('../preflight.cjs');
  const regions = await loadRegions(files, 'hex');
  const plan = buildPlan(fixtures.config({ mode: 'hex' }), files, regions, fixtures.device, fixtures.table());
  assert.deepEqual(plan.regions.map(region => region.offset), [0x1000, 0x8000, 0x10000]);
  assert.equal(plan.partitionSource, 'firmware');
});
