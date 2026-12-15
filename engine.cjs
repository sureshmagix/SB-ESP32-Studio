const fs = require('node:fs/promises');
const path = require('node:path');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');

const chips = ['auto', 'esp32', 'esp32s2', 'esp32s3', 'esp32c2', 'esp32c3',
  'esp32c5', 'esp32c6', 'esp32c61', 'esp32h2', 'esp32h21', 'esp32h4', 'esp32p4'];
const bauds = [115200, 230400, 460800, 921600];
const SECTOR = 4096;
const MAX_FLASH = 128 * 1024 * 1024;
const MAX_HEX = 48 * 1024 * 1024;
const supportedSettings = {
  flash_mode: ['keep', 'qio', 'qout', 'dio', 'dout'],
  flash_freq: ['keep', '80m', '60m', '48m', '40m', '30m', '26m', '24m', '20m', '16m', '15m', '12m'],
  flash_size: ['detect', 'keep', '1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB'],
};

function formatOffset(offset) {
  return `0x${offset.toString(16)}`;
}

function offsetOf(value) {
  if (typeof value !== 'string' || !/^0x[\da-f]{1,8}$/i.test(value.trim())) {
    throw new Error('Use a hexadecimal flash offset, such as 0x10000.');
  }
  const offset = Number(value);
  if (offset % SECTOR) throw new Error(`${value} must start on a 4 KiB sector boundary.`);
  return offset;
}

async function fileInfo(filename, extension, limit = MAX_FLASH) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
    throw new Error('Browse for a firmware file first.');
  }
  const real = await fs.realpath(filename);
  if (path.extname(real).toLowerCase() !== extension) throw new Error(`Choose a ${extension} file.`);
  const stat = await fs.stat(real);
  if (!stat.isFile() || !stat.size || stat.size > limit) {
    throw new Error(`${path.basename(real)} is empty, too large, or isn't a regular file.`);
  }
  return { path: real, name: path.basename(real), size: stat.size };
}

function checkRanges(ranges) {
  let endOfSector = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (start < 0 || end > MAX_FLASH || end <= start) throw new Error('Invalid flash address range.');
    if (start < endOfSector) throw new Error(`Flash erase sectors overlap near ${formatOffset(start)}.`);
    endOfSector = Math.ceil(end / SECTOR) * SECTOR;
  }
}

async function inspectHex(filename) {
  const input = createReadStream(filename, { encoding: 'latin1' });
  const reader = createInterface({ input, crlfDelay: Infinity });
  let base = 0;
  let eof = false;
  let lineNumber = 0;
  const records = [];
  try {
    for await (const row of reader) {
      lineNumber += 1;
      if (!row.trim() && lineNumber > 1) continue;
      const bad = () => new Error(`Invalid Intel HEX record at line ${lineNumber}.`);
      if (eof || !/^:(?:[0-9a-f]{2}){5,260}$/i.test(row)) throw bad();
      const record = Buffer.from(row.slice(1), 'hex');
      const count = record[0];
      const address = record.readUInt16BE(1);
      const type = record[3];
      if (record.length !== count + 5 || (record.reduce((sum, byte) => sum + byte, 0) & 255)) throw bad();
      if (type === 0) {
        if (address + count > 0x10000) throw bad();
        if (count) records.push([base + address, base + address + count]);
      } else {
        const lengths = [null, 0, 2, 4, 2, 4];
        if (address !== 0 || type > 5 || count !== lengths[type]) throw bad();
        if (type === 1) eof = true;
        if (type === 2) base = record.readUInt16BE(4) * 16;
        if (type === 4) base = record.readUInt16BE(4) * 65536;
      }
    }
  } finally {
    reader.close();
    input.destroy();
  }
  if (!eof || !records.length) throw new Error('Intel HEX needs data and an end-of-file record.');
  const spans = [];
  for (const [start, end] of records.sort((a, b) => a[0] - b[0])) {
    const prior = spans.at(-1);
    if (prior && start < prior[1]) throw new Error('Intel HEX data records overlap.');
    if (prior && start === prior[1]) prior[1] = end;
    else spans.push([start, end]);
  }
  checkRanges(spans);
  return spans;
}

async function inspectBin(filename) {
  const file = await fileInfo(filename, '.bin');
  const handle = await fs.open(file.path, 'r');
  try {
    const marker = Buffer.alloc(1);
    await handle.read(marker);
    if (marker[0] === 0x3a) {
      throw new Error(`${file.name} starts with an Intel HEX marker. Check its format and extension.`);
    }
  } finally {
    await handle.close();
  }
  return file;
}

async function inspectFirmware(mode, single, rows) {
  if (mode === 'hex') {
    const file = await fileInfo(single, '.hex', MAX_HEX);
    const regions = await inspectHex(file.path);
    return [{ ...file, offset: 0, regions }];
  }
  if (mode === 'merged') return [{ ...(await inspectBin(single)), offset: 0 }];
  if (mode !== 'addressed' || !Array.isArray(rows) || !rows.length || rows.length > 100) {
    throw new Error('Add between 1 and 100 BIN files and their build-defined offsets.');
  }
  const files = [];
  for (const row of rows) files.push({ ...(await inspectBin(row.path)), offset: offsetOf(row.offset) });
  checkRanges(files.map(file => [file.offset, file.offset + file.size]));
  return files.sort((a, b) => a.offset - b.offset);
}

function flashOptions(settings = {}, forExport = false) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('Invalid flash settings.');
  }
  const args = [];
  for (const [name, choices] of Object.entries(supportedSettings)) {
    const value = settings[name];
    if (value === undefined) continue;
    if (!choices.includes(value)) throw new Error(`Unsupported ${name} value: ${value}.`);
    args.push(`--${name.replace('_', '-')}`, forExport && value === 'detect' ? 'keep' : value);
  }
  return args;
}

async function readManifest(filename) {
  const file = await fileInfo(filename, '.json', 1024 * 1024);
  const data = JSON.parse(await fs.readFile(file.path, 'utf8'));
  if (!data?.flash_files || typeof data.flash_files !== 'object' || Array.isArray(data.flash_files)) {
    throw new Error('This JSON file has no ESP-IDF flash_files map.');
  }
  const extra = data.extra_esptool_args ?? {};
  const chip = extra.chip ?? 'auto';
  if (!chips.includes(chip)) throw new Error(`Unsupported ESP-IDF chip: ${chip}.`);
  if (extra.stub === false || Object.values(data).some(entry =>
    entry && typeof entry === 'object' && [true, 'true', 'True'].includes(entry.encrypted))) {
    throw new Error('This build requires a specialized programming workflow.');
  }
  const base = path.dirname(file.path);
  const rows = [];
  for (const [offset, name] of Object.entries(data.flash_files)) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('Invalid manifest filename.');
    const source = await fs.realpath(path.resolve(base, name));
    const relative = path.relative(base, source);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Keep the manifest and its images together in the original build folder.');
    }
    rows.push({ offset, path: source });
  }
  const settings = data.flash_settings ?? {};
  flashOptions(settings);
  const images = await inspectFirmware('addressed', '', rows);
  return { chip, settings, rows: images.map(image => ({ ...image, offset: formatOffset(image.offset) })) };
}

function firmwareArgs(images) {
  return images.flatMap(image => [formatOffset(image.offset), image.path]);
}

async function ports() {
  const sort = (a, b) => a.path.localeCompare(b.path, undefined, { numeric: true });
  if (process.platform === 'win32') {
    try {
      const { stdout } = await promisify(execFile)('reg.exe',
        ['query', 'HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM'], { timeout: 4000, windowsHide: true });
      return stdout.split(/\r?\n/).flatMap(line => {
        const match = line.match(/^\s*(\S+)\s+REG_SZ\s+(COM\d+)\s*$/i);
        return match ? [{ path: match[2], detail: match[1].split('\\').at(-1) }] : [];
      }).sort(sort);
    } catch (error) {
      if (error.code === 1) return [];
      throw error;
    }
  }
  const mac = process.platform === 'darwin';
  const entries = await fs.readdir('/dev');
  const aliases = new Map();
  if (!mac) {
    const folder = '/dev/serial/by-id';
    for (const name of await fs.readdir(folder).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })) {
      const target = await fs.realpath(path.join(folder, name)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (target) aliases.set(target, name);
    }
  }
  return entries.filter(name => mac ? name.startsWith('cu.') && name !== 'cu.Bluetooth-Incoming-Port'
    : /^(?:ttyUSB|ttyACM|ttyS|ttyAMA|ttyXRUSB|ttyAP)\d+$/.test(name))
    .map(name => ({ path: `/dev/${name}`, detail: aliases.get(`/dev/${name}`) ?? '' })).sort(sort);
}

async function sha256(filename, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function runEngine(executable, args, { signal, emit, timeout = 120_000 }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', TERM: 'dumb', PYTHONIOENCODING: 'utf-8' },
    });
    let escalation;
    let timedOut = false;
    let watchdog;
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { timedOut = true; stop(); }, timeout);
      watchdog.unref();
    };
    const stop = () => {
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 1600);
      escalation.unref();
    };
    signal.addEventListener('abort', stop, { once: true });
    arm();
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on('line', value => {
        arm();
        const line = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
        if (line) emit(line);
      });
    }
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(escalation);
      clearTimeout(watchdog);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error('Flashing engine timed out without output. Check the connection and return the board to download mode.'));
      else if (code !== 0) reject(new Error(`esptool exited with status ${code}. See the session log.`));
      else resolve();
    });
  });
}

module.exports = { chips, bauds, formatOffset, inspectFirmware, readManifest,
  flashOptions, firmwareArgs, ports, sha256, runEngine, supportedSettings, offsetOf };
