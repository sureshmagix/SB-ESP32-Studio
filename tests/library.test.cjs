const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { FirmwareLibrary } = require('../library.cjs');
const { image } = require('./helpers/fixtures.cjs');

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'firmware-library-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = image('esp32s3', 512, false);
  app.writeUInt32LE(0xabcd5432, 32);
  app.write('1.2.3\0', 48); app.write('blink\0', 80);
  app[app.length - 1] = app.subarray(32, 544).reduce((a, b) => a ^ b, 0xef);
  const source = path.join(dir, 'app.bin');
  await fs.writeFile(source, app);
  return { dir, app, source, lib: new FirmwareLibrary(dir) };
}

test('library copies, identifies, deduplicates and removes an application', async t => {
  const { dir, source, app, lib } = await setup(t);
  const item = await lib.import(source, 'addressed');
  assert.equal(item.chip, 'esp32s3'); assert.equal(item.version, '1.2.3');
  assert.equal((await lib.import(source, 'addressed')).id, item.id);
  assert.equal((await lib.list()).length, 1);
  await fs.unlink(source);
  const selected = await lib.select(item.id);
  assert.deepEqual(await fs.readFile(selected.path), app);
  const staged = path.join(dir, 'staged'); await fs.copyFile(selected.path, staged);
  await lib.verifySnapshot(await fs.realpath(selected.path), staged);
  await fs.writeFile(staged, Buffer.alloc(app.length));
  await assert.rejects(lib.verifySnapshot(await fs.realpath(selected.path), staged), /changed or is damaged/);
  await lib.remove(item.id);
  assert.equal((await lib.list()).length, 0);
  await assert.rejects(lib.select(item.id), /not found/);
});

test('library rejects corrupted files, invalid formats and traversal IDs', async t => {
  const { source, lib } = await setup(t);
  const item = await lib.import(source, 'addressed');
  const selected = await lib.select(item.id);
  await fs.writeFile(selected.path, 'corrupt');
  await assert.rejects(lib.select(item.id), /changed or is damaged/);
  await lib.import(source, 'addressed');
  assert.equal((await lib.select(item.id)).sha256, item.sha256);
  await assert.rejects(lib.import(source, 'hex'), /\.hex/);
  await assert.rejects(lib.select('../app'), /Invalid library entry/);
});
