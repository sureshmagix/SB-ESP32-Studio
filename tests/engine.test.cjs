const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectFirmware, readManifest, flashOptions, runEngine } = require('../engine.cjs');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb esp32 test '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('manifest resolves the project offsets and rejects erase-sector collisions', async t => {
  const dir = await workspace(t);
  const images = ['boot.bin', 'app image.bin'];
  for (const name of images) await fs.writeFile(path.join(dir, name), Buffer.alloc(128, 0xe9));
  const filename = path.join(dir, 'flasher_args.json');
  await fs.writeFile(filename, JSON.stringify({
    extra_esptool_args: { chip: 'esp32' }, flash_settings: { flash_mode: 'dio' },
    flash_files: { '0x10000': images[1], '0x1000': images[0] },
  }));
  const result = await readManifest(filename);
  assert.equal(result.chip, 'esp32');
  assert.deepEqual(result.rows.map(row => row.offset), ['0x1000', '0x10000']);
  assert.deepEqual(flashOptions(result.settings), ['--flash-mode', 'dio']);
  const rows = result.rows.map(row => ({ ...row, offset: '0x1000' }));
  await assert.rejects(inspectFirmware('addressed', '', rows), /erase sectors overlap/);
});

test('Intel HEX validates checksums and retains sparse addresses', async t => {
  const filename = path.join(await workspace(t), 'release.hex');
  const text = ':020000040001F9\n:020000000102FB\n:021000000304E7\n:00000001FF\n';
  await fs.writeFile(filename, text);
  const [file] = await inspectFirmware('hex', filename, []);
  assert.deepEqual(file.regions, [[0x10000, 0x10002], [0x11000, 0x11002]]);
  await fs.writeFile(filename, text.replace('0102FB', '0102FA'));
  await assert.rejects(inspectFirmware('hex', filename, []), /line 2/);
});

test('process streaming handles carriage-return progress and final lines', async () => {
  const lines = [];
  await runEngine(process.execPath, ['-e', "process.stdout.write('connect\\rwrite\\nverify')"], {
    signal: new AbortController().signal, emit: line => lines.push(line),
  });
  assert.deepEqual(lines, ['connect', 'write', 'verify']);
});

test('merged and addressed BIN modes preserve offsets and reject invalid inputs', async t => {
  const dir = await workspace(t);
  const filename = path.join(dir, 'firmware.bin');
  await fs.writeFile(filename, Buffer.from([0xe9, 0, 1, 2]));
  const [merged] = await inspectFirmware('merged', filename, []);
  assert.equal(merged.offset, 0);
  const [addressed] = await inspectFirmware('addressed', '', [{ path: filename, offset: '0x10000' }]);
  assert.equal(addressed.offset, 0x10000);
  for (const offset of ['10000', '0x10001', '-1', '0x8000000']) {
    await assert.rejects(inspectFirmware('addressed', '', [{ path: filename, offset }]));
  }
  await assert.rejects(inspectFirmware('addressed', '', []));
  await fs.writeFile(filename, ':00000001FF');
  await assert.rejects(inspectFirmware('merged', filename, []), /Intel HEX marker/);
  await fs.writeFile(filename, '');
  await assert.rejects(inspectFirmware('merged', filename, []), /empty/);
});

test('all documented flash settings work for flashing and export', () => {
  const settings = {
    flash_mode: ['keep', 'qio', 'qout', 'dio', 'dout'],
    flash_freq: ['keep', '80m', '60m', '48m', '40m', '30m', '26m', '24m', '20m', '16m', '15m', '12m'],
    flash_size: ['detect', 'keep', '1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB'],
  };
  for (const [key, values] of Object.entries(settings)) {
    for (const value of values) {
      assert.deepEqual(flashOptions({ [key]: value }), [key.replace('_', '-').replace(/^/, '--'), value]);
      assert.equal(flashOptions({ [key]: value }, true)[1], value === 'detect' ? 'keep' : value);
    }
    assert.throws(() => flashOptions({ [key]: 'invalid' }), /Unsupported/);
  }
  for (const input of [null, [], 'invalid']) assert.throws(() => flashOptions(input), /Invalid/);
});

test('engine failures and cancellation propagate to the session', async () => {
  await assert.rejects(runEngine(process.execPath, ['-e', 'process.exit(2)'], {
    signal: new AbortController().signal, emit() {},
  }), /status 2/);
  const controller = new AbortController();
  const reason = new Error('Cancelled by operator');
  await assert.rejects(runEngine(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], {
    signal: controller.signal,
    emit() { controller.abort(reason); },
  }), /Cancelled by operator/);
});

test('manifest refuses paths and symlinks outside its build folder', async t => {
  const root = await workspace(t); const build = path.join(root, 'build'); await fs.mkdir(build);
  const external = path.join(root, 'outside.bin'); await fs.writeFile(external, Buffer.from([0xe9, 0, 1]));
  const manifest = path.join(build, 'flasher_args.json');
  await fs.writeFile(manifest, JSON.stringify({ flash_files: { '0x1000': '../outside.bin' } }));
  await assert.rejects(readManifest(manifest), /together/);
  if (process.platform !== 'win32') {
    await fs.symlink(external, path.join(build, 'link.bin'));
    await fs.writeFile(manifest, JSON.stringify({ flash_files: { '0x1000': 'link.bin' } }));
    await assert.rejects(readManifest(manifest), /together/);
  }
});
test('malformed HEX records, missing EOF and overlapping records are rejected', async t => {
  const filename = path.join(await workspace(t), 'invalid.hex');
  for (const contents of [':020000000102FB\n', ':020000000102FB\n:020001000304F6\n:00000001FF\n', ':00000001FF\n:00000001FF\n', ':00000002FE\n:00000001FF\n']) {
    await fs.writeFile(filename, contents); await assert.rejects(inspectFirmware('hex', filename, []));
  }
});
test('silent engine operations time out and terminate', async () => {
  await assert.rejects(runEngine(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    signal: new AbortController().signal, emit() {}, timeout: 80,
  }), /timed out/);
});
