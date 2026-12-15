const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectApp } = require('../ota.cjs');
const { image, merged } = require('./helpers/fixtures.cjs');

function appImage() {
  const data = image('esp32s3', 512, false);
  data.writeUInt32LE(0xabcd5432, 32);
  data.write('1.0\0', 48);
  data.write('sensor\0', 80);
  data[data.length - 1] = data.subarray(32, 544).reduce((acc, byte) => acc ^ byte, 0xef);
  return data;
}

test('OTA requires a standalone ESP-IDF app with a valid checksum', () => {
  const data = appImage();
  const info = inspectApp(data);
  assert.equal(info.chip, 'esp32s3');
  assert.equal(info.project, 'sensor');
  assert.equal(info.version, '1.0');
  assert.throws(() => inspectApp(merged()), /app BIN/);
  assert.throws(() => inspectApp(Buffer.concat([data, data])), /trailing/);
  data[300] ^= 1;
  assert.throws(() => inspectApp(data), /checksum/);
});

const { buildRequest, trigger } = require('../ota.cjs');
test('OTA sends only the hosted URL and keeps credentials on the board request', async () => {
  const input = { endpoint: 'https://board.local/ota', url: 'https://example.org/app.bin?v=2', token: 'test' };
  assert.throws(() => buildRequest({ ...input, url: 'http://example.org/app.bin' }), /HTTPS/);
  assert.throws(() => buildRequest({ ...input, endpoint: 'http://board.local/ota' }), /HTTPS/);
  const result = await trigger(input, async (endpoint, options) => {
    assert.equal(endpoint, input.endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer test');
    assert.deepEqual(JSON.parse(options.body), { url: input.url });
    return new Response(null, { status: 202 });
  });
  assert.deepEqual(result, { ok: true, status: 202 });
});

test('tracking follows only the accepted job on the same board', async () => {
  const { status } = require('../ota.cjs');
  const input = { endpoint: 'https://board.local/ota', url: 'https://example.org/app.bin', token: 'test' };
  const { id } = await trigger(input, async () => new Response(null, { headers: { 'X-OTA-ID': 'job-3' } }));
  assert.equal(id, 'job-3');
  const result = await status(input, id, async (target, options) => {
    assert.equal(target.href, 'https://board.local/ota/status?id=job-3');
    assert.equal(options.headers.Authorization, 'Bearer test');
    return Response.json({ id, state: 'downloading', percent: 43 });
  });
  assert.equal(result.percent, 43);
  await assert.rejects(status(input, id, async () => Response.json({ id: 'old', state: 'confirmed' })), /Unexpected/);
  await assert.rejects(status(input, id, async () => Response.json({ id, state: 'installing', percent: 101 })), /Invalid/);
  const rollback = await status(input, id, async () => Response.json({ id, state: 'rolled_back', version: '1.0' }));
  assert.equal(rollback.state, 'rolled_back');
  assert.equal(rollback.version, '1.0');
});

test('network dashboard uses the board endpoint, limits response size and preserves unknowns', async () => {
  const { deviceInfo } = require('../ota.cjs');
  const info = await deviceInfo({ endpoint: 'https://board.local/ota', token: 'secret' }, async (url, options) => {
    assert.equal(url, 'https://board.local/device');
    assert.equal(options.headers.Authorization, 'Bearer secret');
    assert.equal(options.redirect, 'error');
    return Response.json({ chip: 'ESP32', mac: 'aa:bb:cc:dd:ee:ff', ip: '192.168.1.5', version: '1.0', flashSize: 4194304 });
  });
  assert.equal(info.flashSize, 4194304);
  assert.equal(info.version, '1.0');
  const unknown = await deviceInfo({ endpoint: 'http://board.local/ota' }, async () => Response.json({ chip: 123, flashSize: -1 }));
  assert.equal(unknown.chip, null);
  assert.equal(unknown.flashSize, null);
  await assert.rejects(deviceInfo({ endpoint: 'http://board.local/ota', token: 'secret' }), /HTTPS/);
  await assert.rejects(deviceInfo({ endpoint: 'https://board.local/ota' }, async () => new Response('x'.repeat(4097))), /too large/);
});
