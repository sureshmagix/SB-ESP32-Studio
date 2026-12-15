const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspectImage, parseDevice, parsePartitions, buildPlan, loadRegions, validateInput } = require('../preflight.cjs');
const { ProgressTracker, diagnose } = require('../telemetry.cjs');
const { device, image, table, merged, config, hexRecord } = require('./helpers/fixtures.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

test('image validation checks target, revision, checksum, digest and truncation', () => {
  assert.equal(inspectImage(image(), device).segments, 1);
  assert.equal(inspectImage(image('esp32', 1, false), device).length, 48);
  assert.throws(() => inspectImage(image('esp32c3'), device), /target chip/);
  assert.throws(() => inspectImage(image(), { ...device, revision: 400 }), /revision/);
  const broken = image(); broken[40] ^= 1;
  assert.throws(() => inspectImage(broken, device), /checksum/);
  const hash = image(); hash[hash.length - 1] ^= 1;
  assert.throws(() => inspectImage(hash, device), /digest/);
  for (const length of [0, 10, 25, 80, image().length - 1]) assert.throws(() => inspectImage(image().subarray(0, length), device));
});
test('device detection handles esptool output, package suffixes and missing information', () => {
  const lines = ['Chip type: ESP32-D0WDQ6 (revision v1.0)', 'MAC: aa:bb:cc:dd:ee:01', 'Detected flash size: 4MB'];
  assert.equal(parseDevice(lines).chip, 'esp32');
  assert.equal(parseDevice(lines.map(line => line.replace('ESP32-D0WDQ6', 'ESP32-C61FH4'))).chip, 'esp32c61');
  assert.throws(() => parseDevice(lines.map(line => line.replace('ESP32-D0WDQ6', 'ESP32-E99'))), /Could not confirm/);
  assert.throws(() => parseDevice(lines.slice(1)), /Could not confirm/);
});
test('partition validation checks MD5, overlaps, alignment and table collisions', () => {
  assert.equal(parsePartitions(table()).length, 2);
  const corrupt = table(); corrupt[14] ^= 1;
  assert.throws(() => parsePartitions(corrupt), /MD5/);
  assert.throws(() => parsePartitions(table([{ type: 1, subtype: 2, offset: 0x8000, size: 4096, label: 'bad' }])), /overlap/);
  assert.throws(() => parsePartitions(table([{ type: 0, subtype: 0, offset: 0x11000, size: 4096, label: 'bad' }])), /alignment/);
});
function plan(data = merged(), settings = {}) {
  return buildPlan(config({ settings: { ...config().settings, ...settings } }), [{ name: 'merged.bin', size: data.length, sha256: 'test' }], [{ offset: 0, data, name: 'merged.bin' }], device);
}
test('merged preflight shows erase ranges, hashes, partitions and affected user data', () => {
  const result = plan();
  assert.equal(result.partitionSource, 'firmware');
  assert.equal(result.regions[0].eraseEnd % 4096, 0);
  assert.ok(result.warnings.some(value => value.includes('nvs')));
  assert.equal(result.files[0].sha256, 'test');
  assert.throws(() => plan(merged(), { flash_size: '8MB' }), /physical flash/);
  const invalid = merged(); invalid[0x1000] = 0;
  assert.throws(() => plan(invalid), /header/);
});
test('app-only preflight validates existing layout, app boundary and chip', () => {
  const run = (data, offset = 0x10000, current = table()) => buildPlan(config({ mode: 'addressed' }), [], [{ offset, data, name: 'app.bin' }], device, current);
  assert.equal(run(image()).partitionSource, 'device');
  assert.throws(() => run(image(), 0x11000), /must start/);
  assert.throws(() => run(image('esp32c3')), /target chip/);
  assert.throws(() => run(Buffer.alloc(0x100001), 0x10000), /header|exceeds/);
  assert.throws(() => run(image(), 0x200000), /outside/);
  assert.throws(() => run(image(), 0x10000, Buffer.alloc(4096, 0xff)), /No valid/);
});
test('image and partition layouts cannot exceed detected capacity', () => {
  const data = merged();
  table([{ type: 0, subtype: 0, offset: 0x10000, size: 8 * 1048576, label: 'large' }]).copy(data, 0x8000);
  assert.throws(() => plan(data), /capacity/);
});
test('HEX loader preserves sparse regions for image and capacity checks', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-hex-')); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const filename = path.join(folder, 'app.hex');
  const app = image();
  const lines = [hexRecord(0, 4, Buffer.from([0, 1]))];
  for (let at = 0; at < app.length; at += 16) lines.push(hexRecord(at, 0, app.subarray(at, at + 16)));
  lines.push(':00000001FF'); await fs.writeFile(filename, lines.join('\n'));
  const files = await require('../engine.cjs').inspectFirmware('hex', filename, []);
  const regions = await loadRegions(files, 'hex');
  assert.deepEqual(regions[0].data, app); assert.equal(regions[0].offset, 0x10000);
  assert.equal(buildPlan(config({ mode: 'hex' }), files, regions, device, table()).totalBytes, app.length);
});
test('input validation rejects unsupported settings and table offsets', () => {
  assert.equal(validateInput(config()).partitionOffset, '0x8000');
  assert.throws(() => validateInput(config({ settings: { flash_mode: 'custom' } })), /Unsupported/);
  assert.throws(() => validateInput(config({ partitionOffset: '0x8001' })), /sector/);
});
test('overall progress is byte-weighted, monotonic, and distinguishes verification', () => {
  let now = 0;
  const tracker = new ProgressTracker([{ size: 100 }, { size: 900 }], () => now);
  tracker.accept('Writing at 0x1000 0%'); now = 1000;
  const halfway = tracker.accept('Writing at 0x1000 [50/100] 50.0%');
  assert.equal(halfway.overallPercent, 5); assert.equal(halfway.bytesPerSecond, 50);
  assert.equal(tracker.accept('Wrote 100 bytes').region, 1);
  assert.equal(tracker.accept('Hash of data verified.').region, 1);
  assert.equal(tracker.accept('Writing at 0x10000 0%').overallPercent, 10);
  now = 2000; assert.ok(Math.abs(tracker.accept('Writing at 0x10000 50%').overallPercent - 55) < 0.000001);
  assert.equal(tracker.accept('Wrote 900 bytes').overallPercent, 100);
  assert.equal(tracker.accept('Hash of data verified.').verified, 2);
});
test('diagnostics retain concrete recovery actions', () => {
  assert.match(diagnose('Failed to connect: Wrong boot mode').advice, /BOOT/);
  assert.match(diagnose('Permission denied').advice, /permissions/);
  assert.match(diagnose('Target chip ID does not match').advice, /target/);
  assert.match(diagnose('Verification failed').title, /Integrity/);
});

test('HEX rejects payload crossing an application boundary into unallocated flash', () => {
  const smallTable = table([{ type: 0, subtype: 0, offset: 0x10000, size: 4096, label: 'app' }]);
  const data = Buffer.alloc(8192, 0x42); image().copy(data);
  assert.throws(() => buildPlan(config({ mode: 'hex' }), [], [{ offset: 0x10000, data, name: 'overflow.hex' }], device, smallTable), /outside the known partition/);
});
test('HEX converted from a merged image retains erased padding and validates embedded applications', () => {
  const data = merged();
  const result = buildPlan(config({ mode: 'hex' }), [], [{ offset: 0, data, name: 'merged.hex' }], device, table());
  assert.equal(result.partitionSource, 'firmware'); assert.equal(result.totalBytes, data.length);
});
