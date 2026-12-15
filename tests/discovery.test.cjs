const { test } = require('node:test');
const assert = require('node:assert/strict');
const { discover, endpointFor } = require('../discovery.cjs');

test('discovery validates and deduplicates board endpoints and closes the browser', async () => {
  let stopped = false, destroyed = false;
  const service = { name: 'Board', host: 'esp32.local.', port: 443, txt: { scheme: 'https' } };
  const devices = await discover({ duration: 5, create: () => ({
    find(options, callback) {
      assert.equal(options.type, 'sb-esp32');
      callback(service); callback(service);
      callback({ ...service, host: 'bad.example.com' });
      return { stop() { stopped = true; } };
    },
    destroy() { destroyed = true; },
  }) });
  assert.deepEqual(devices, [{ name: 'Board', endpoint: 'https://esp32.local:443/ota' }]);
  assert.ok(stopped && destroyed);
  assert.equal(endpointFor({ ...service, txt: {} }), null);
});
