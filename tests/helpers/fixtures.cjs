const { createHash } = require('node:crypto');
const { chipIds } = require('../../preflight.cjs');
const device = { chip: 'esp32', revision: 100, mac: 'aa:bb:cc:dd:ee:01', flashSize: 4 * 1048576, description: 'ESP32-D0WD (revision v1.0)' };
function image(chip = 'esp32', size = 128, hashed = true) {
  const end = Math.ceil((24 + 8 + size + 1) / 16) * 16;
  const data = Buffer.alloc(end + (hashed ? 32 : 0));
  data[0] = 0xe9; data[1] = 1; data[2] = 2; data[3] = 0x20;
  data.writeUInt16LE(chipIds[chip], 12); data.writeUInt16LE(100, 15); data.writeUInt16LE(399, 17); data[23] = Number(hashed);
  data.writeUInt32LE(0x3ffb0000, 24); data.writeUInt32LE(size, 28); data.fill(0xa5, 32, 32 + size);
  let checksum = 0xef; for (const byte of data.subarray(32, 32 + size)) checksum ^= byte;
  data[end - 1] = checksum;
  if (hashed) createHash('sha256').update(data.subarray(0, end)).digest().copy(data, end);
  return data;
}
function table(entries = [{ type: 1, subtype: 2, offset: 0x9000, size: 0x6000, label: 'nvs' },
  { type: 0, subtype: 0, offset: 0x10000, size: 0x100000, label: 'factory' }]) {
  const data = Buffer.alloc(4096, 0xff);
  entries.forEach((entry, index) => {
    const at = index * 32; data.writeUInt16LE(0x50aa, at); data[at + 2] = entry.type; data[at + 3] = entry.subtype;
    data.writeUInt32LE(entry.offset, at + 4); data.writeUInt32LE(entry.size, at + 8);
    data.fill(0, at + 12, at + 32); data.write(entry.label, at + 12, 16, 'utf8');
  });
  data.writeUInt16LE(0xebeb, entries.length * 32);
  createHash('md5').update(data.subarray(0, entries.length * 32)).digest().copy(data, entries.length * 32 + 16);
  return data;
}
function merged(chip = 'esp32') {
  const app = image(chip);
  const data = Buffer.alloc(0x10000 + app.length, 0xff);
  image(chip).copy(data, require('../../preflight.cjs').bootOffset(chip)); table().copy(data, 0x8000); app.copy(data, 0x10000);
  return data;
}
function config(extra = {}) {
  return { port: '/dev/mock', chip: 'auto', baud: 115200, mode: 'merged', single: '', rows: [],
    settings: { flash_mode: 'keep', flash_freq: 'keep', flash_size: 'keep' }, partitionOffset: '0x8000', ...extra };
}
function hexRecord(address, type, data) {
  const record = Buffer.alloc(data.length + 5); record[0] = data.length; record.writeUInt16BE(address, 1); record[3] = type; data.copy(record, 4);
  record[record.length - 1] = (-record.subarray(0, -1).reduce((sum, byte) => sum + byte, 0)) & 255;
  return ':' + record.toString('hex').toUpperCase();
}
module.exports = { device, image, table, merged, config, hexRecord };
