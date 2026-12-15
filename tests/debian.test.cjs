const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { gunzipSync } = require('node:zlib');

test('portable Debian archive contains ordered control/data members with root ownership and executable permissions', async t => {
  const { createDebianArchive } = await import('../scripts/debian.mjs');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-deb-test-')); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  for (const name of ['DEBIAN', 'opt/studio', 'usr/share/applications']) await fs.mkdir(path.join(folder, name), { recursive: true });
  await fs.writeFile(path.join(folder, 'DEBIAN/control'), 'Package: studio\nVersion: 1.1.0\nArchitecture: amd64\nMaintainer: SB\nDescription: Test\n');
  await fs.writeFile(path.join(folder, 'opt/studio/chrome-sandbox'), 'native executable'); await fs.chmod(path.join(folder, 'opt/studio/chrome-sandbox'), 0o755);
  await fs.chmod(path.join(folder, 'opt/studio'), 0o700);
  await fs.writeFile(path.join(folder, 'usr/share/applications/studio.desktop'), 'desktop entry');
  const filename = path.join(folder, 'studio.deb'); await createDebianArchive(folder, filename);
  const data = await fs.readFile(filename); assert.equal(data.subarray(0, 8).toString(), '!<arch>\n');
  const members = []; let at = 8;
  while (at < data.length) {
    assert.equal(data.subarray(at + 58, at + 60).toString(), '`\n');
    const name = data.subarray(at, at + 16).toString().trim().replace(/\/$/, '');
    const size = Number(data.subarray(at + 48, at + 58).toString().trim());
    members.push({ name, data: data.subarray(at + 60, at + 60 + size) }); at += 60 + size + size % 2;
  }
  assert.deepEqual(members.map(member => member.name), ['debian-binary', 'control.tar.gz', 'data.tar.gz']);
  assert.equal(members[0].data.toString(), '2.0\n');
  const entries = new Map();
  for (const member of members.slice(1)) {
    const tar = gunzipSync(member.data); let index = 0;
    while (index + 512 <= tar.length && tar[index] !== 0) {
      const row = tar.subarray(index, index + 512);
      const name = row.subarray(0, 100).toString().split('\0')[0];
      const number = (start, end) => parseInt(row.subarray(start, end).toString().replace(/\0/g, '').trim() || '0', 8);
      entries.set(name, { mode: number(100, 108), uid: number(108, 116), gid: number(116, 124) });
      index += 512 + Math.ceil(number(124, 136) / 512) * 512;
    }
  }
  assert.ok(entries.has('./control') || entries.has('control'));
  assert.equal(entries.get('opt/studio/').mode, 0o755);
  assert.equal(entries.get('opt/studio/chrome-sandbox').mode, 0o4755);
  assert.equal(entries.get('usr/share/applications/studio.desktop').mode, 0o644);
  for (const entry of entries.values()) { assert.equal(entry.uid, 0); assert.equal(entry.gid, 0); }
});
