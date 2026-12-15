'use strict';

const { createHash } = require('node:crypto');
const { chipIds, inspectImage } = require('./preflight.cjs');

function inspectApp(data) {
  if (data.length < 288 || data.readUInt32LE(32) !== 0xabcd5432 || data.readUInt32LE(28) < 256) {
    throw new Error('Choose an ESP-IDF app BIN with an application descriptor, not a merged image or bootloader.');
  }
  const chip = Object.keys(chipIds).find(key => chipIds[key] === data.readUInt16LE(12));
  if (!chip) throw new Error('Unknown target chip.');
  // Validate the image structure without assuming a connected board revision.
  const revision = data.readUInt16LE(15) || data[14] * 100;
  const image = inspectImage(data, { chip, revision });
  if (image.length !== data.length) throw new Error('Unexpected trailing data. Use a standalone app without appended signature blocks.');
  const field = offset => data.toString('utf8', offset, offset + 32).split('\0')[0];
  return { chip, project: field(80), version: field(48), size: data.length,
    sha256: createHash('sha256').update(data).digest('hex') };
}

function buildRequest({ endpoint, url, token = '' }) {
  const board = new URL(endpoint);
  const firmware = new URL(url);
  if (!['https:', 'http:'].includes(board.protocol) || board.username || board.password || board.hash)
    throw new Error('Enter an HTTP or HTTPS board endpoint without embedded credentials or fragments.');
  if (firmware.protocol !== 'https:' || firmware.username || firmware.password || firmware.hash)
    throw new Error('Use an HTTPS firmware URL without embedded credentials or fragments.');
  if (token && board.protocol !== 'https:') throw new Error('Use HTTPS for Bearer authentication.');
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  return { endpoint: board.href, options: { method: 'POST', headers, redirect: 'error',
    body: JSON.stringify({ url: firmware.href }) } };
}

async function trigger(input, request = fetch) {
  const { endpoint, options } = buildRequest(input);
  const response = await request(endpoint, { ...options, signal: AbortSignal.timeout(15000) });
  await response.body?.cancel();
  const id = response.headers.get('X-OTA-ID');
  const trackable = response.ok && /^[a-zA-Z0-9_-]{1,100}$/.test(id || '');
  return { ok: response.ok, status: response.status, ...(trackable ? { id } : {}) };
}

async function status(input, id, request = fetch) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid update ID.');
  const { endpoint, options } = buildRequest(input);
  const target = new URL(endpoint);
  target.pathname = target.pathname.replace(/\/$/, '') + '/status';
  target.search = new URLSearchParams({ id });
  const headers = { 'Cache-Control': 'no-cache' };
  if (options.headers.Authorization) headers.Authorization = options.headers.Authorization;
  const response = await request(target, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Status unavailable.');
  }
  const data = await response.json();
  if (data?.id !== id || !['queued', 'downloading', 'installing', 'rebooting', 'confirmed', 'failed', 'rolled_back'].includes(data.state))
    throw new Error('Unexpected update status.');
  const percent = data.percent;
  if (percent != null && (!Number.isFinite(percent) || percent < 0 || percent > 100))
    throw new Error('Invalid progress.');
  return { state: data.state, percent, version: typeof data.version === 'string' ? data.version.slice(0, 64) : '' };
}

async function deviceInfo({ endpoint, token = '' }, request = fetch) {
  const board = new URL(endpoint);
  if (!['http:', 'https:'].includes(board.protocol) || board.username || board.password || board.hash || board.search)
    throw new Error('Enter a board endpoint without credentials, query or fragment.');
  if (token && board.protocol !== 'https:') throw new Error('Use HTTPS for Bearer authentication.');
  board.pathname = board.pathname.replace(/\/[^/]*\/?$/, '/device');
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await request(board.href, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) { await response.body?.cancel(); throw new Error('Device information unavailable.'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty device response.');
  let bytes = 0, chunks = [];
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 4096) throw new Error('Device response too large.');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const data = JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8'));
  const text = value => typeof value === 'string' && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
  return { chip: text(data.chip), mac: text(data.mac), ip: text(data.ip), version: text(data.version),
    flashSize: Number.isSafeInteger(data.flashSize) && data.flashSize > 0 && data.flashSize <= 268435456 ? data.flashSize : null };
}

module.exports = { inspectApp, buildRequest, trigger, status, deviceInfo };
