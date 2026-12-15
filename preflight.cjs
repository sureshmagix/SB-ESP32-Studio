'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { chips, bauds, flashOptions, offsetOf } = require('./engine.cjs');

// ESP image header fields and partition records follow Espressif's documented
// binary formats. These checks never replace esptool's device security checks.
const chipIds = { esp32: 0, esp32s2: 2, esp32s3: 9, esp32c2: 12, esp32c3: 5,
  esp32c5: 23, esp32c6: 13, esp32c61: 20, esp32h2: 16, esp32h21: 25, esp32h4: 28, esp32p4: 18 };
const sector = 4096;
const digest = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest();
const bootOffset = chip => ['esp32', 'esp32s2'].includes(chip) ? 0x1000
  : ['esp32c5', 'esp32h4', 'esp32p4'].includes(chip) ? 0x2000 : 0;

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid project configuration.');
  if (!chips.includes(input.chip) || !bauds.includes(input.baud)) throw new Error('Select a valid chip and baud rate.');
  if (!['merged', 'hex', 'addressed'].includes(input.mode)) throw new Error('Select a firmware format.');
  if (typeof input.port !== 'string' || input.port.length > 1024) throw new Error('Invalid serial port.');
  flashOptions(input.settings ?? {});
  const partitionOffset = offsetOf(input.partitionOffset ?? '0x8000');
  if (partitionOffset < 0x1000 || partitionOffset > 0x7fff000) throw new Error('Invalid partition table offset.');
  return { port: input.port, chip: input.chip, baud: input.baud, manual: input.manual === true,
    mode: input.mode, single: input.single ?? '', rows: input.rows ?? [],
    settings: Object.fromEntries(['flash_mode', 'flash_freq', 'flash_size'].map(key => [key, input.settings?.[key] ?? 'keep'])),
    partitionOffset: `0x${partitionOffset.toString(16)}` };
}

function parseDevice(lines) {
  const text = lines.join('\n');
  const description = text.match(/(?:Chip type:|Chip is)\s*(ESP32[^\r\n]*)/i)?.[1];
  const family = description?.match(/^ESP32-([SCHPE]\d+)/i)?.[1]?.toLowerCase();
  const chip = description ? (family ? `esp32${family}` : 'esp32') : null;
  const revision = description?.match(/revision\s+v?(\d+)(?:\.(\d+))?/i);
  const size = text.match(/Detected flash size:\s*(\d+)\s*([KM])B/i);
  const mac = text.match(/(?:Base MAC|MAC):\s*((?:[\da-f]{2}:){5}[\da-f]{2})(?!:)/i)?.[1]?.toLowerCase();
  if (!Object.hasOwn(chipIds, chip) || !size || !revision || !mac) {
    throw new Error('Could not confirm chip, revision, MAC and flash capacity. Check the Identify log; secured or unrecognized devices require a specialized workflow.');
  }
  return { chip, description, mac, revision: Number(revision[1]) * 100 + Number(revision[2] ?? 0),
    flashSize: Number(size[1]) * (size[2].toUpperCase() === 'M' ? 1048576 : 1024) };
}

function inspectImage(buffer, device, name = 'Firmware') {
  if (buffer.length < 24 || buffer[0] !== 0xe9) throw new Error(`${name}: missing ESP image header.`);
  const count = buffer[1];
  if (!count || count > 16 || buffer[2] > 3 || buffer[23] > 1) throw new Error(`${name}: invalid ESP image header.`);
  const chipId = buffer.readUInt16LE(12);
  if (chipId !== chipIds[device.chip]) throw new Error(`${name}: target chip ID ${chipId} does not match ${device.chip.toUpperCase()}.`);
  const min = buffer.readUInt16LE(15) || buffer[14] * 100;
  const max = buffer.readUInt16LE(17);
  if (device.revision < min || (max && max !== 65535 && device.revision > max)) {
    throw new Error(`${name}: chip revision is outside the firmware's supported range.`);
  }
  let cursor = 24;
  let checksum = 0xef;
  for (let index = 0; index < count; index++) {
    if (cursor + 8 > buffer.length) throw new Error(`${name}: truncated segment header.`);
    const size = buffer.readUInt32LE(cursor + 4);
    cursor += 8;
    if (size > 0x1000000 || cursor + size > buffer.length) throw new Error(`${name}: truncated or oversized segment.`);
    for (const byte of buffer.subarray(cursor, cursor + size)) checksum ^= byte;
    cursor += size;
  }
  const checksumAt = Math.ceil((cursor + 1) / 16) * 16 - 1;
  if (checksumAt >= buffer.length || buffer[checksumAt] !== checksum) throw new Error(`${name}: image checksum mismatch.`);
  let length = checksumAt + 1;
  if (buffer[23] === 1) {
    if (length + 32 > buffer.length || !digest(buffer.subarray(0, length)).equals(buffer.subarray(length, length + 32))) {
      throw new Error(`${name}: appended SHA-256 digest mismatch.`);
    }
    length += 32;
  }
  return { chipId, minRevision: min, maxRevision: max, length, segments: count };
}

function parsePartitions(buffer, tableOffset = 0x8000) {
  const entries = [];
  for (let cursor = 0; cursor < Math.min(buffer.length, 0xc00); cursor += 32) {
    const row = buffer.subarray(cursor, cursor + 32);
    if (row.length < 32) throw new Error('Truncated partition table.');
    if (row.every(byte => byte === 0xff)) break;
    if (row.readUInt16LE(0) === 0xebeb) {
      if (!row.subarray(2, 16).every(byte => byte === 0xff) ||
        !digest(buffer.subarray(0, cursor), 'md5').equals(row.subarray(16))) throw new Error('Partition table MD5 mismatch.');
      break;
    }
    if (row.readUInt16LE(0) !== 0x50aa) throw new Error('Invalid partition table magic. Check the partition table offset.');
    const entry = { type: row[2], subtype: row[3], offset: row.readUInt32LE(4), size: row.readUInt32LE(8),
      label: row.subarray(12, 28).toString('utf8').split('\0')[0], flags: row.readUInt32LE(28) };
    if (!entry.size || entry.offset % sector || (entry.type === 0 && entry.offset % 0x10000)) throw new Error('Invalid partition size or alignment.');
    entries.push(entry);
  }
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  let end = 0;
  for (const entry of sorted) {
    if (entry.offset < end || (entry.offset < tableOffset + sector && entry.offset + entry.size > tableOffset)) {
      throw new Error('Partition table contains overlapping partitions or overlaps itself.');
    }
    end = entry.offset + entry.size;
  }
  return entries;
}

async function loadRegions(images, mode) {
  const regions = [];
  let total = 0;
  for (const file of images) {
    if (mode !== 'hex') {
      const data = await fs.readFile(file.path);
      total += data.length;
      if (total > 128 * 1048576) throw new Error('The combined firmware exceeds 128 MiB.');
      regions.push({ offset: file.offset, data, name: file.name });
    } else {
      const records = [];
      let base = 0;
      for (const line of (await fs.readFile(file.path, 'utf8')).split(/\r?\n/)) {
        if (!line) continue;
        const record = Buffer.from(line.slice(1), 'hex');
        if (record[3] === 2) base = record.readUInt16BE(4) * 16;
        if (record[3] === 4) base = record.readUInt16BE(4) * 65536;
        if (record[3] === 0 && record[0]) records.push({ offset: base + record.readUInt16BE(1), data: record.subarray(4, 4 + record[0]) });
      }
      records.sort((a, b) => a.offset - b.offset);
      let group = [];
      let start = 0;
      let end = -1;
      const flush = () => { if (group.length) regions.push({ offset: start, data: Buffer.concat(group), name: file.name }); };
      for (const record of records) {
        if (record.offset !== end) { flush(); group = []; start = record.offset; }
        group.push(record.data);
        end = record.offset + record.data.length;
      }
      flush();
    }
  }
  return regions.sort((a, b) => a.offset - b.offset);
}

function buildPlan(input, images, regions, device, deviceTable) {
  if (input.chip !== 'auto' && input.chip !== device.chip) throw new Error('The selected chip does not match the connected board.');
  const tableOffset = Number(input.partitionOffset);
  const dataAt = address => {
    const region = regions.find(item => address >= item.offset && address < item.offset + item.data.length);
    return region ? region.data.subarray(address - region.offset) : null;
  };
  const incomingTable = dataAt(tableOffset);
  const hasTable = incomingTable?.length >= 2 && incomingTable.readUInt16LE(0) === 0x50aa;
  // A write covering the table must carry a valid table, never an erased or
  // arbitrary replacement. App-only/data-only writes use the device's table.
  if (incomingTable && !hasTable) throw new Error('The firmware overwrites the partition table without supplying a valid replacement.');
  const table = hasTable ? incomingTable : deviceTable;
  const partitions = table ? parsePartitions(table, tableOffset) : [];
  if (!partitions.length) throw new Error('No valid partition layout is available. Include the build partition table or check the on-device table offset.');
  const warnings = [];
  let existingPartitions = [];
  if (hasTable && deviceTable) {
    try { existingPartitions = parsePartitions(deviceTable, tableOffset); }
    catch { warnings.push('The existing partition table is unrecognized. Existing data preservation cannot be confirmed.'); }
  } else existingPartitions = partitions;
  const selectedSize = /^\d+MB$/.test(input.settings.flash_size) ? parseInt(input.settings.flash_size) * 1048576 : device.flashSize;
  if (selectedSize > device.flashSize) throw new Error('Selected flash size exceeds the detected physical flash capacity.');
  const limit = Math.min(selectedSize, device.flashSize);
  for (const entry of partitions) if (entry.offset + entry.size > limit) throw new Error(`Partition ${entry.label} exceeds the available flash capacity.`);
  const executable = new Map();
  const checkImage = (address, required, name) => {
    const data = dataAt(address);
    if (!data) return;
    const paddedContainer = input.mode === 'merged' || (input.mode === 'hex' && regions.some(region => region.offset < address && region.offset + region.data.length > address));
    if (paddedContainer && address !== bootOffset(device.chip) && data.subarray(0, 24).every(byte => byte === 0xff)) return;
    if (required || data[0] === 0xe9) executable.set(address, inspectImage(data, device, name));
  };
  const boot = bootOffset(device.chip);
  checkImage(boot, true, 'Bootloader');
  if (input.mode === 'merged' && !executable.has(boot)) throw new Error('Merged BIN does not contain a bootloader at the chip-specific boot offset. Use Addressed BINs for app-only files.');
  for (const entry of partitions.filter(entry => entry.type === 0)) checkImage(entry.offset, true, entry.label);
  if (input.mode === 'merged' && !partitions.some(entry => entry.type === 0 && executable.has(entry.offset))) {
    throw new Error('Merged firmware does not contain a valid application image.');
  }
  for (const region of regions) {
    const partition = partitions.find(entry => region.offset >= entry.offset && region.offset < entry.offset + entry.size);
    if (!partition || partition.type === 0) checkImage(region.offset, false, region.name);
    const end = region.offset + region.data.length;
    if (end > limit) throw new Error(`${region.name} exceeds the available flash capacity.`);
    if (input.mode === 'addressed') {
      if (partition && end > partition.offset + partition.size) throw new Error(`${region.name} exceeds partition ${partition.label}.`);
      if (partition?.type === 0 && region.offset !== partition.offset) throw new Error('Application updates must start at the application partition offset.');
      if (partition && partition.type === 0 && !executable.has(region.offset)) throw new Error(`${region.name}: invalid application image.`);
      if (!partition && region.offset !== boot && region.offset !== tableOffset) throw new Error(`${region.name} is outside the known partition layout.`);
      if (!partition && end > (region.offset === boot ? tableOffset : tableOffset + sector)) throw new Error(`${region.name} overlaps the next reserved region.`);
    }
    if (input.mode === 'hex') {
      const allowed = [[boot, tableOffset + sector], ...partitions.map(entry => [entry.offset, entry.offset + entry.size])].sort((a, b) => a[0] - b[0]);
      let cursor = region.offset;
      const gap = gapEnd => {
        if (gapEnd <= cursor) return;
        // A HEX conversion of a merged image may retain erased padding. Other
        // data outside the layout is not a valid partition update.
        if (!region.data.subarray(cursor - region.offset, gapEnd - region.offset).every(byte => byte === 0xff)) {
          throw new Error(`${region.name} writes outside the known partition layout near 0x${cursor.toString(16)}.`);
        }
        cursor = gapEnd;
      };
      for (const [start, stop] of allowed) {
        if (stop <= cursor || start >= end) continue;
        gap(Math.min(start, end));
        cursor = Math.min(end, Math.max(cursor, stop));
      }
      gap(end);
    }
  }
  for (const [address, info] of executable) {
    const partition = partitions.find(entry => entry.type === 0 && entry.offset === address);
    if (partition && info.length > partition.size) throw new Error(`Application ${partition.label} exceeds its partition.`);
    if (address === boot && address + info.length > tableOffset) throw new Error('Bootloader exceeds the space before the partition table.');
  }
  if (hasTable) warnings.push('The partition table will be replaced. Existing data may be incompatible with the new layout.');
  if (input.mode === 'merged') warnings.push('Merged BIN writes include padding between images and can erase stored settings and filesystem data.');
  if (!executable.size) warnings.push('This plan writes data only; no executable firmware image is included.');
  const planRegions = regions.map(region => {
    const end = region.offset + region.data.length;
    const eraseStart = Math.floor(region.offset / sector) * sector;
    const eraseEnd = Math.ceil(end / sector) * sector;
    const affected = partitions.filter(entry => entry.offset < eraseEnd && entry.offset + entry.size > eraseStart);
    const existingAffected = existingPartitions.filter(entry => entry.offset < eraseEnd && entry.offset + entry.size > eraseStart);
    for (const entry of affected.filter(entry => entry.type === 1)) warnings.push(`Stored data in ${entry.label} will be affected by this write.`);
    for (const entry of existingAffected.filter(entry => entry.type === 1)) warnings.push(`Existing stored data in ${entry.label} will be affected by this write.`);
    if (input.mode === 'hex' && !affected.length && !(region.offset <= boot && end > boot) && !(region.offset <= tableOffset && end > tableOffset)) throw new Error(`${region.name} is outside the known partition layout.`);
    for (const entry of affected.filter(entry => entry.type === 0)) {
      if (input.mode !== 'merged' && region.offset > entry.offset && !executable.has(entry.offset)) throw new Error('Application updates must include the complete image from its partition offset.');
    }
    return { name: region.name, offset: region.offset, end, size: region.data.length, eraseStart, eraseEnd,
      partitions: affected.map(entry => entry.label), existingPartitions: existingAffected.map(entry => entry.label), image: executable.get(region.offset) ?? null };
  });
  return { device, settings: input.settings, port: input.port, baud: input.baud, manual: input.manual,
    partitionOffset: tableOffset, partitionSource: hasTable ? 'firmware' : 'device', partitions, existingPartitions,
    regions: planRegions, totalBytes: planRegions.reduce((sum, row) => sum + row.size, 0),
    files: images.map(file => ({ name: file.name, size: file.size, sha256: file.sha256 })), warnings: [...new Set(warnings)] };
}

module.exports = { chipIds, bootOffset, validateInput, parseDevice, inspectImage, parsePartitions, loadRegions, buildPlan };
