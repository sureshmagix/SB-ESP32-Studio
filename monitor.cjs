'use strict';

const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');

function monitorOptions(input) {
  if (!input || typeof input.path !== 'string' || !input.path || input.path.length > 1024 ||
    !Number.isInteger(input.baudRate) || input.baudRate < 300 || input.baudRate > 3000000 ||
    ![5, 6, 7, 8].includes(input.dataBits) || ![1, 1.5, 2].includes(input.stopBits) ||
    !['none', 'even', 'odd', 'mark', 'space'].includes(input.parity)) throw new Error('Invalid serial monitor settings.');
  return { path: input.path, baudRate: input.baudRate, dataBits: input.dataBits, stopBits: input.stopBits,
    parity: input.parity, rtscts: input.rtscts === true, dtr: input.dtr === true, rts: input.rts === true };
}

function encodeSend(value, hex, ending = 'none') {
  if (typeof value !== 'string' || value.length > 16384 || !['none', 'lf', 'cr', 'crlf'].includes(ending)) throw new Error('Invalid serial message.');
  if (hex) {
    const clean = value.replace(/\s/g, '');
    if (!/^(?:[\da-f]{2})+$/i.test(clean)) throw new Error('Enter HEX bytes such as 01 A0 FF.');
    return Buffer.from(clean, 'hex');
  }
  return Buffer.from(value + ({ none: '', lf: '\n', cr: '\r', crlf: '\r\n' }[ending]), 'utf8');
}

class SerialMonitor {
  constructor({ createPort, listPorts, emit, record, wait = delay }) {
    Object.assign(this, { createPort, listPorts, emit, record, wait });
    this.port = null; this.desired = null; this.leased = false; this.identity = null;
    this.queue = Promise.resolve();
  }
  serialize(callback) {
    const job = this.queue.then(callback);
    this.queue = job.catch(() => {});
    return job;
  }
  state(status, message, options = this.desired) { this.emit({ type: 'state', status, message, options }); }
  async open(options) {
    const listed = await this.listPorts();
    const info = listed.find(port => port.path === options.path);
    if (!info) throw new Error('Serial port disconnected. Rescan and select the device.');
    const port = this.createPort({ ...options, autoOpen: false, highWaterMark: 4096 });
    const decoder = new StringDecoder('utf8');
    this.port = port;
    port.on('data', buffer => {
      const text = decoder.write(buffer);
      const hex = buffer.toString('hex').match(/../g)?.join(' ').toUpperCase() ?? '';
      this.emit({ type: 'data', text, hex });
      this.record(`RX ${text} [HEX ${hex}]`, 'info', 'serial');
    });
    port.on('error', error => { this.state('error', error.message); this.record(error.message, 'error', 'serial'); });
    port.on('close', error => {
      const tail = decoder.end();
      if (tail) this.emit({ type: 'data', text: tail, hex: '' });
      if (this.port === port) this.port = null;
      if (!this.leased) this.state(error ? 'error' : 'disconnected', error?.message ?? 'Serial monitor disconnected.');
    });
    try {
      await new Promise((resolve, reject) => port.open(error => error ? reject(error) : resolve()));
      await new Promise((resolve, reject) => port.set({ dtr: options.dtr, rts: options.rts }, error => error ? reject(error) : resolve()));
      this.identity = info;
      this.state('connected', `Connected to ${options.path} at ${options.baudRate} baud.`, options);
    } catch (error) { await this.close(); throw error; }
  }
  async close() {
    const port = this.port;
    if (port?.isOpen) await new Promise((resolve, reject) => port.close(error => error ? reject(error) : resolve()));
    if (this.port === port) this.port = null;
  }
  start(input) {
    return this.serialize(async () => {
      if (this.leased) throw new Error('Wait for the device operation to finish.');
      const options = monitorOptions(input);
      await this.close();
      this.desired = null;
      await this.open(options);
      this.desired = options;
    });
  }
  stop() {
    this.desired = null;
    return this.serialize(async () => { await this.close(); this.state('disconnected', 'Serial monitor disconnected.'); });
  }
  write(input) {
    return this.serialize(async () => {
      if (this.leased || !this.port?.isOpen) throw new Error('Connect the serial monitor before sending data.');
      const data = encodeSend(input?.value, input?.hex === true, input?.ending);
      await new Promise((resolve, reject) => this.port.write(data, error => error ? reject(error) : resolve()));
      await new Promise((resolve, reject) => this.port.drain(error => error ? reject(error) : resolve()));
      this.record(`TX ${input.hex ? data.toString('hex') : data.toString('utf8')}`, 'info', 'serial');
    });
  }
  async withReleased(callback) {
    if (this.leased) throw new Error('Device is already in use.');
    this.leased = true;
    try {
      await this.serialize(async () => {
        await this.close();
        if (this.desired) this.state('paused', 'Monitor paused for the device operation.');
      });
      return await callback();
    } finally {
      try {
        if (this.desired) {
          this.state('reconnecting', 'Reconnecting the serial monitor…');
          let lastError;
          for (let attempt = 0; attempt < 8 && this.desired; attempt++) {
            await this.wait(350);
            if (!this.desired) break;
            let reconnected = false;
            await this.serialize(async () => {
              const desired = this.desired;
              if (!desired) return;
              const listed = await this.listPorts();
              if (this.desired !== desired) return;
              const serial = this.identity?.serialNumber;
              const match = serial ? listed.find(item => item.serialNumber === serial && item.vendorId === this.identity.vendorId && item.productId === this.identity.productId)
                : listed.find(item => item.path === desired.path);
              if (!match) { lastError = new Error('Original serial device has not reappeared.'); return; }
              try {
                await this.open({ ...desired, path: match.path });
                if (this.desired !== desired) { await this.close(); return; }
                desired.path = match.path; lastError = null; reconnected = true;
              } catch (error) { lastError = error; }
            });
            if (reconnected) break;
          }
          if (lastError && this.desired) {
            this.state('error', `Reconnect failed: ${lastError.message}`);
            this.record(`Serial monitor reconnect failed: ${lastError.message}`, 'warning', 'serial');
          }
        }
      } catch (error) { this.state('error', `Reconnect failed: ${error.message}`); }
      finally { this.leased = false; }
    }
  }
}

module.exports = { SerialMonitor, monitorOptions, encodeSend };
