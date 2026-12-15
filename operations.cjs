'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { inspectFirmware, flashOptions, firmwareArgs, sha256 } = require('./engine.cjs');
const { validateInput, parseDevice, loadRegions, buildPlan } = require('./preflight.cjs');
const { ProgressTracker } = require('./telemetry.cjs');
const { describeCommand } = require('./command-learning.cjs');

function connectionArgs(input, baud = input.baud) {
  const args = ['--chip', input.chip, '--port', input.port, '--baud', String(baud)];
  if (input.manual) args.push('--before', 'no-reset');
  return args;
}

function writeArgs(input, images) {
  return [...connectionArgs(input), 'write-flash', ...flashOptions(input.settings), ...firmwareArgs(images)];
}

class Operations {
  constructor({ tool, listPorts, tempRoot, send, verifySnapshot = async () => {}, now = Date.now }) {
    Object.assign(this, { tool, listPorts, tempRoot, send, verifySnapshot, now });
    this.prepared = null;
  }
  async connection(input, baud = input.baud) {
    if (!(await this.listPorts()).some(port => port.path === input.port)) throw new Error('Serial device disconnected. Rescan and select a currently detected port.');
    return connectionArgs(input, baud);
  }
  async identify(input, session) {
    const args = await this.connection(input, 115200);
    const lines = [];
    await this.tool([...args, '--after', 'no-reset', 'flash-id'], {
      ...session, emit(line) { lines.push(line); session.emit(line); },
    });
    session.signal.throwIfAborted();
    const device = parseDevice(lines);
    this.send({ type: 'device', device });
    return device;
  }
  async discard() {
    const prepared = this.prepared;
    this.prepared = null;
    if (prepared) await fs.rm(prepared.folder, { recursive: true, force: true });
  }
  async prepare(raw, session, { publish = true } = {}) {
    await this.discard();
    const input = validateInput(raw);
    const source = await inspectFirmware(input.mode, input.single, input.rows);
    if (source.reduce((sum, file) => sum + file.size, 0) > 128 * 1048576) throw new Error('Combined input files exceed 128 MiB.');
    const folder = await fs.mkdtemp(path.join(this.tempRoot, 'sb-plan-'));
    let retained = false;
    try {
      const images = [];
      for (const [index, file] of source.entries()) {
        session.signal.throwIfAborted();
        const staged = path.join(folder, `${index}${path.extname(file.path)}`);
        await fs.copyFile(file.path, staged);
        await this.verifySnapshot(file.path, staged);
        images.push({ ...file, path: staged });
      }
      // Validate the actual bytes that will be written, after copying them.
      const validated = await inspectFirmware(input.mode, images[0].path,
        images.map(file => ({ path: file.path, offset: `0x${file.offset.toString(16)}` })));
      for (const [index, file] of validated.entries()) {
        Object.assign(images[index], file, { name: source[index].name, sha256: await sha256(file.path, session.signal) });
      }
      const regions = await loadRegions(images, input.mode);
      const device = await this.identify(input, session);
      const tableOffset = Number(input.partitionOffset);
      if (tableOffset + 4096 > device.flashSize) throw new Error('Partition table offset exceeds physical flash capacity.');
      const deviceTable = await this.readTable(input, folder, session);
      const plan = buildPlan(input, images, regions, device, deviceTable);
      plan.writeArgs = writeArgs(input, images);
      plan.writeLearning = describeCommand(plan.writeArgs);
      plan.id = randomUUID();
      plan.expiresAt = this.now() + 15 * 60_000;
      this.prepared = { input, images, plan, folder,
        tableHash: deviceTable ? require('node:crypto').createHash('sha256').update(deviceTable).digest('hex') : null };
      retained = true;
      session.signal.throwIfAborted();
      if (publish) this.send({ type: 'plan', plan });
      session.emit(`Preflight passed: ${plan.regions.length} regions, ${plan.totalBytes} bytes. ${publish ? 'Review the plan before writing.' : 'Continuing with direct flash.'}`);
      return plan;
    } finally {
      if (!retained) await fs.rm(folder, { recursive: true, force: true });
    }
  }
  async flashDirect(input, session) {
    try {
      const plan = await this.prepare(input, session, { publish: false });
      for (const region of plan.regions) session.emit(`Write ${region.name}: 0x${region.offset.toString(16)}–0x${(region.end - 1).toString(16)}; erase 0x${region.eraseStart.toString(16)}–0x${(region.eraseEnd - 1).toString(16)}.`);
      for (const warning of plan.warnings) session.emit(`Warning: ${warning}`);
      session.signal.throwIfAborted();
      await this.flash(plan.id, session);
    } finally {
      await this.discard();
    }
  }
  async readTable(input, folder, session) {
    const destination = path.join(folder, 'device-partitions.bin');
    const args = await this.connection(input, 115200);
    await this.tool([...args, '--after', 'no-reset', 'read-flash', input.partitionOffset, '0x1000', destination], session);
    session.signal.throwIfAborted();
    return fs.readFile(destination);
  }
  async flash(id, session) {
    const prepared = this.prepared;
    if (!prepared || id !== prepared.plan.id || this.now() > prepared.plan.expiresAt) throw new Error('Flash plan expired or invalid. Prepare and review a new plan.');
    this.prepared = null; // a confirmation is single-use, including failed attempts
    const { input, plan, images, folder } = prepared;
    try {
      const device = await this.identify(input, session);
      if (['chip', 'mac', 'flashSize', 'revision'].some(key => device[key] !== plan.device[key])) throw new Error('Connected device changed after review. Prepare a new flash plan.');
      if (prepared.tableHash) {
        const table = await this.readTable(input, folder, session);
        if (require('node:crypto').createHash('sha256').update(table).digest('hex') !== prepared.tableHash) throw new Error('Device partition table changed after review. Prepare a new plan.');
      }
      for (const file of images) {
        if (await sha256(file.path, session.signal) !== file.sha256) throw new Error('Prepared firmware checksum changed. Prepare a new plan.');
        session.emit(`SHA-256  ${file.sha256}  ${file.name}`);
      }
      const tracker = new ProgressTracker(plan.regions);
      await this.connection(input);
      session.signal.throwIfAborted();
      await this.tool(writeArgs(input, images), {
        ...session, emit: line => {
          session.emit(line);
          const progress = tracker.accept(line);
          if (progress) this.send({ type: 'progress', ...progress });
        },
      });
      session.emit(`Write completed for ${plan.totalBytes} bytes. Confirm firmware boots using the serial monitor.`);
    } finally { await fs.rm(folder, { recursive: true, force: true }); }
  }
}

module.exports = { Operations };
