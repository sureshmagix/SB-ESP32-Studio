'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validateInput } = require('./preflight.cjs');
const { levelFor } = require('./telemetry.cjs');

class Journal {
  constructor(folder, onError = () => {}) {
    this.filename = path.join(folder, `session-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.jsonl`);
    this.failure = null;
    this.onError = onError;
    this.queue = fs.mkdir(folder, { recursive: true }).then(() => fs.writeFile(this.filename, '', { mode: 0o600 }));
    this.queue.catch(() => {});
  }
  append(message, level = levelFor(message), source = 'studio') {
    const entry = { timestamp: new Date().toISOString(), level, source, message: String(message) };
    this.queue = this.queue.then(() => fs.appendFile(this.filename, JSON.stringify(entry) + '\n')).catch(error => {
      if (!this.failure) { this.failure = error; this.onError(error); }
    });
    return entry;
  }
  async flush() { await this.queue; if (this.failure) throw this.failure; }
  async export(destination, format = 'text') {
    await this.flush();
    if (path.resolve(destination) === path.resolve(this.filename)) throw new Error('Choose a destination distinct from the active session journal.');
    if (format === 'jsonl') { await fs.copyFile(this.filename, destination); return; }
    const output = await fs.open(destination, 'w', 0o600);
    const input = createReadStream(this.filename, { encoding: 'utf8' });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        const entry = JSON.parse(line);
        await output.write(`${entry.timestamp}  ${entry.level.toUpperCase()}  [${entry.source}] ${entry.message}\n`);
      }
    } finally { reader.close(); input.destroy(); await output.close(); }
  }
}

function profileConfig(value, base) {
  const config = validateInput(value);
  const resolve = value => {
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw new Error('Invalid firmware path in profile.');
    return value ? path.resolve(base, value) : '';
  };
  if (!Array.isArray(config.rows) || config.rows.length > 100) throw new Error('Invalid profile image list.');
  config.single = resolve(config.single);
  config.rows = config.rows.map(row => {
    if (!row || typeof row !== 'object') throw new Error('Invalid profile image.');
    const filename = resolve(row.path);
    const { offsetOf } = require('./engine.cjs');
    offsetOf(row.offset);
    return { path: filename, name: path.basename(filename), offset: row.offset };
  });
  return config;
}

class ProfileStore {
  constructor(folder) { this.filename = path.join(folder, 'profiles.json'); this.queue = Promise.resolve(); }
  async list() {
    try {
      const data = JSON.parse(await fs.readFile(this.filename, 'utf8'));
      if (!Array.isArray(data) || data.length > 100) throw new Error('Invalid saved profile database.');
      return data.map(item => this.validate(item, path.dirname(this.filename)));
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  validate(item, base) {
    if (!item || item.version !== 1 || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 100) throw new Error('Invalid project profile name or version.');
    return { version: 1, name: item.name.trim(), config: profileConfig(item.config, base) };
  }
  mutate(callback) {
    const operation = this.queue.then(async () => {
      const items = await callback(await this.list());
      await fs.mkdir(path.dirname(this.filename), { recursive: true });
      const staged = `${this.filename}.${randomUUID()}.tmp`;
      try { await fs.writeFile(staged, JSON.stringify(items, null, 2), { mode: 0o600 }); await fs.rename(staged, this.filename); }
      finally { await fs.rm(staged, { force: true }); }
      return items;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
  save(item) {
    const profile = this.validate(item, path.dirname(this.filename));
    return this.mutate(items => {
      const existing = items.findIndex(entry => entry.name === profile.name);
      if (existing !== -1) items[existing] = profile;
      else { if (items.length >= 100) throw new Error('A maximum of 100 profiles can be saved.'); items.push(profile); }
      return items;
    });
  }
  remove(name) { return this.mutate(items => items.filter(item => item.name !== name)); }
  async import(filename) {
    if ((await fs.stat(filename)).size > 1048576) throw new Error('Profile is larger than 1 MiB.');
    const item = this.validate(JSON.parse(await fs.readFile(filename, 'utf8')), path.dirname(filename));
    await this.save(item);
    return item;
  }
  async export(item, filename) {
    const profile = this.validate(item, path.dirname(this.filename));
    const relative = value => value ? path.relative(path.dirname(filename), value) || path.basename(value) : '';
    profile.config.single = relative(profile.config.single);
    profile.config.rows = profile.config.rows.map(row => ({ ...row, path: relative(row.path) }));
    await fs.writeFile(filename, JSON.stringify(profile, null, 2), { mode: 0o600 });
  }
}

module.exports = { Journal, ProfileStore, profileConfig };
