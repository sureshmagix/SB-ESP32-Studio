'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { inspectFirmware, sha256 } = require('./engine.cjs');
const { inspectApp } = require('./ota.cjs');

class FirmwareLibrary {
  constructor(folder) { this.folder = path.join(folder, 'firmware-library'); this.queue = Promise.resolve(); }
  validId(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}-(merged|addressed|hex)$/.test(id)) throw new Error('Invalid library entry.');
    return id;
  }
  paths(id) {
    this.validId(id);
    return { meta: path.join(this.folder, id + '.json'), file: path.join(this.folder, id + (id.endsWith('-hex') ? '.hex' : '.bin')) };
  }
  async list() {
    let names;
    try { names = await fs.readdir(this.folder); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const entries = [];
    for (const name of names.filter(name => /^[a-f0-9]{64}-(merged|addressed|hex)\.json$/.test(name))) {
      const id = name.slice(0, -5);
      try {
        const item = JSON.parse(await fs.readFile(this.paths(id).meta, 'utf8'));
        if (item.id !== id || item.sha256 !== id.slice(0, 64) || item.mode !== id.slice(65) || typeof item.name !== 'string' || item.name.length > 255 || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > 128 * 1048576 || typeof item.importedAt !== 'string') throw new Error('Invalid metadata');
        entries.push({ id, path: this.paths(id).file, sha256: item.sha256, mode: item.mode, name: item.name, size: item.size,
          importedAt: item.importedAt, chip: typeof item.chip === 'string' ? item.chip.slice(0, 30) : null,
          version: typeof item.version === 'string' ? item.version.slice(0, 100) : null });
      } catch (error) { throw new Error(`Cannot read firmware library entry ${id}: ${error.message}`); }
    }
    return entries.sort((a, b) => b.importedAt.localeCompare(a.importedAt));
  }
  serial(fn) { const operation = this.queue.then(fn); this.queue = operation.catch(() => {}); return operation; }
  import(filename, mode) { return this.serial(async () => {
    if (!['merged', 'addressed', 'hex'].includes(mode) || typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('Invalid firmware selection.');
    const ext = mode === 'hex' ? '.hex' : '.bin';
    if (path.extname(filename).toLowerCase() !== ext) throw new Error(`Choose a ${ext} file for this mode.`);
    const stat = await fs.stat(filename);
    if (!stat.isFile() || !stat.size || stat.size > (mode === 'hex' ? 48 : 128) * 1048576) throw new Error('Firmware is empty or too large.');
    await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
    const temp = path.join(this.folder, `.import-${randomUUID()}${ext}`);
    try {
      await fs.copyFile(filename, temp);
      await inspectFirmware(mode, temp, [{ path: temp, offset: '0x0' }]);
      const size = (await fs.stat(temp)).size;
      const digest = await sha256(temp);
      const id = `${digest}-${mode}`;
      const dest = this.paths(id);
      const existing = (await this.list()).find(item => item.id === id);
      if (existing) {
        try { await this.select(id); }
        catch (error) {
          if (!/Library file (is missing|changed or is damaged)/.test(error.message)) throw error;
          await fs.rename(temp, dest.file);
        }
        return existing;
      }
      let chip = null, version = null;
      if (mode === 'addressed') {
        try { const info = inspectApp(await fs.readFile(temp)); chip = info.chip; version = info.version || null; } catch { /* Data or unrecognized image. */ }
      }
      const item = { id, sha256: digest, mode, name: path.basename(filename).slice(0, 255), size, importedAt: new Date().toISOString(), chip, version };
      await fs.rename(temp, dest.file);
      const metadataTemp = `${dest.meta}.${randomUUID()}.tmp`;
      try { await fs.writeFile(metadataTemp, JSON.stringify(item), { mode: 0o600 }); await fs.rename(metadataTemp, dest.meta); }
      catch (error) { await fs.rm(dest.file, { force: true }); throw error; }
      finally { await fs.rm(metadataTemp, { force: true }); }
      return item;
    } finally { await fs.rm(temp, { force: true }); }
  }); }
  async select(id) {
    const item = (await this.list()).find(entry => entry.id === this.validId(id));
    if (!item) throw new Error('Library entry not found.');
    const filename = this.paths(id).file;
    let stat;
    try { stat = await fs.stat(filename); } catch { throw new Error('Library file is missing. Import it again.'); }
    if (!stat.isFile() || stat.size !== item.size || await sha256(filename) !== item.sha256) throw new Error('Library file changed or is damaged. Import it again.');
    return { ...item, path: filename };
  }
  async verifySnapshot(original, snapshot) {
    let folder;
    try { folder = await fs.realpath(this.folder); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (path.dirname(original) !== folder) return;
    const name = path.basename(original);
    const match = /^([a-f0-9]{64}-(?:merged|addressed|hex))\.(?:bin|hex)$/.exec(name);
    if (!match || path.basename(this.paths(match[1]).file) !== name) throw new Error('Invalid library file path.');
    const item = (await this.list()).find(entry => entry.id === match[1]);
    if (!item || (await fs.stat(snapshot)).size !== item.size || await sha256(snapshot) !== item.sha256)
      throw new Error('Library file changed or is damaged. Import it again.');
  }
  remove(id) { return this.serial(async () => {
    const item = (await this.list()).find(entry => entry.id === this.validId(id));
    if (!item) throw new Error('Library entry not found.');
    const files = this.paths(id);
    await fs.unlink(files.meta);
    await fs.rm(files.file, { force: true });
  }); }
}
module.exports = { FirmwareLibrary };
