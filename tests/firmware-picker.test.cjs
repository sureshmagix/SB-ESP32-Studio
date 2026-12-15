const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { FirmwarePicker, pickerOptions } = require('../firmware-picker.cjs');
async function workspace(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-picker-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true })); return folder;
}
test('Browse allows HEX and BIN immediately in either single-file mode', async t => {
  const folder = await workspace(t); const filename = path.join(folder, 'release.HEX');
  await fs.writeFile(filename, ':00000001FF\n');
  const calls = []; const picker = new FirmwarePicker({ showOpenDialog: async (parent, options) => {
    calls.push({ parent, options }); return { canceled: false, filePaths: [filename] };
  } });
  const parent = {};
  for (const mode of ['merged', 'hex']) {
    const result = await picker.pick(parent, mode);
    assert.equal(result.mode, 'hex'); assert.equal(result.path, filename);
    assert.deepEqual(calls.at(-1).options.filters[0].extensions, ['bin', 'hex']);
    assert.equal(calls.at(-1).parent, parent);
  }
  assert.equal(calls[1].options.defaultPath, folder);
});
test('a BIN selected from HEX mode switches back to merged mode', async t => {
  const folder = await workspace(t); const filename = path.join(folder, 'release.bin'); await fs.writeFile(filename, Buffer.from([0xe9]));
  const picker = new FirmwarePicker({ showOpenDialog: async () => ({ canceled: false, filePaths: [filename] }) });
  assert.equal((await picker.pick({}, 'hex')).mode, 'merged');
  assert.equal((await picker.pick({}, 'addressed')).mode, 'addressed');
});
test('cancelling or failing the native picker releases it for retry', async () => {
  let count = 0;
  const picker = new FirmwarePicker({ showOpenDialog: async () => {
    count++; if (count === 1) throw new Error('dialog unavailable'); return { canceled: true, filePaths: [] };
  } });
  await assert.rejects(picker.pick({}, 'merged'), /dialog unavailable/);
  assert.equal(await picker.pick({}, 'hex'), null); assert.equal(picker.busy, false);
});
test('invalid and empty files are rejected, and addressed mode only accepts BIN', async t => {
  const folder = await workspace(t); let filename = path.join(folder, 'release.hex'); await fs.writeFile(filename, ':00000001FF\n');
  const picker = new FirmwarePicker({ showOpenDialog: async () => ({ canceled: false, filePaths: [filename] }) });
  await assert.rejects(picker.pick({}, 'addressed'), /must be BIN/);
  filename = path.join(folder, 'empty.bin'); await fs.writeFile(filename, ''); await assert.rejects(picker.pick({}, 'merged'), /nonempty/);
  filename = path.join(folder, 'wrong.txt'); await fs.writeFile(filename, 'text'); await assert.rejects(picker.pick({}, 'hex'), /\.bin or \.hex/);
  assert.throws(() => pickerOptions('unsupported'), /valid firmware mode/);
});
