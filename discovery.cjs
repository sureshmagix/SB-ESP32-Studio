'use strict';

const { Bonjour } = require('bonjour-service');

function endpointFor(service) {
  const host = (service.host || '').replace(/\.$/, '').toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\.local$/.test(host) ||
      !Number.isInteger(service.port) || service.port < 1 || service.port > 65535) return null;
  const scheme = service.txt?.scheme;
  if (scheme !== 'https' && scheme !== 'http') return null;
  return { name: String(service.name || host).slice(0, 100), endpoint: `${scheme}://${host}:${service.port}/ota` };
}

function discover({ duration = 4000, create = onError => new Bonjour({}, onError) } = {}) {
  return new Promise((resolve, reject) => {
    let bonjour, browser, timer, done = false;
    const found = new Map();
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      browser?.stop();
      bonjour?.destroy();
      if (error) reject(new Error('Network discovery failed. Check local network access.'));
      else resolve([...found.values()].sort((a, b) => a.name.localeCompare(b.name)));
    }
    try {
      bonjour = create(finish);
      browser = bonjour.find({ type: 'sb-esp32', protocol: 'tcp' }, service => {
        const item = endpointFor(service);
        if (item && found.size < 100) found.set(item.endpoint, item);
      });
      timer = setTimeout(() => finish(), duration);
    } catch (error) { finish(error); }
  });
}
module.exports = { discover, endpointFor };
