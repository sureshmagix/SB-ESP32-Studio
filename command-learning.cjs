'use strict';

const { randomUUID } = require('node:crypto');

const options = {
  '--chip': 'Selects the ESP chip family, or asks esptool to detect it.',
  '--port': 'Selects the serial port used to reach the board.',
  '--baud': 'Sets the serial transfer speed in bits per second.',
  '--before': 'Controls how esptool enters the bootloader before the command.',
  '--after': 'Controls whether esptool resets the board after the command.',
  '--flash-mode': 'Selects the flash I/O mode in a bootable image header; keep preserves the image setting.',
  '--flash-freq': 'Selects the flash clock in a bootable image header; keep preserves the image setting.',
  '--flash-size': 'Selects the flash size in a bootable image header; keep preserves the image setting and detect uses the detected size.',
  '--format': 'Selects the format of the merged output file.',
  '-o': 'Names the output file created by the merge.',
};
const commands = {
  'flash-id': 'Connects to the board and reads flash identification and capacity.',
  'read-flash': 'Reads a range of flash into a local file. Studio uses it to inspect the existing partition table.',
  'write-flash': 'Erases affected sectors and writes the supplied image regions to flash.',
  'merge-bin': 'Combines image regions into a local file; it does not write to the board.',
};
function displayArg(value) {
  return /^[a-z0-9_./:\\-]+$/i.test(value) ? value : JSON.stringify(value);
}
function describeCommand(args) {
  const operation = args.find(arg => Object.hasOwn(commands, arg));
  const parts = [];
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (Object.hasOwn(options, token)) {
      const value = args[++i];
      parts.push({ label: value === undefined ? token : `${token} ${displayArg(value)}`, explanation: options[token] });
    } else if (Object.hasOwn(commands, token)) {
      parts.push({ label: token, explanation: commands[token] });
    } else if (token.startsWith('-')) {
      parts.push({ label: displayArg(token), explanation: 'Option not recognized by Studio; consult esptool documentation.' });
    } else if (operation && ['write-flash', 'merge-bin'].includes(operation)) {
      const explanation = positional++ % 2 === 0
        ? 'Start address in flash for the following file.' : 'Firmware file paired with the preceding flash address.';
      parts.push({ label: displayArg(token), explanation });
    } else if (operation === 'read-flash') {
      const meanings = ['Starting flash address to read.', 'Number of bytes to read.', 'Local destination for the bytes read.'];
      parts.push({ label: displayArg(token), explanation: meanings[positional++] || 'Additional argument; consult esptool documentation.' });
    } else {
      parts.push({ label: displayArg(token), explanation: 'Argument not recognized by Studio; consult esptool documentation.' });
    }
  }
  return { operation: operation || 'unknown', command: ['esptool', ...args.map(displayArg)].join(' '), parts };
}
function explainOutput(line) {
  if (/hash of data verified/i.test(line)) return 'esptool reports that the written data passed its verification check. This does not confirm the firmware boots or establish its authenticity.';
  if (/^writing at /i.test(line)) return 'esptool reports write progress for the current region.';
  if (/^wrote\s+\d+/i.test(line)) return 'esptool reports that the region was written; check for the subsequent verification result.';
  if (/^(hard resetting|resetting)/i.test(line)) return 'esptool reports a reset operation.';
  if (/detected flash size/i.test(line)) return 'esptool reports the detected physical flash capacity.';
  if (/chip type:|chip is /i.test(line)) return 'esptool reports the detected chip and, when available, its revision.';
  if (/(?:base mac|mac):/i.test(line)) return 'esptool reports a device MAC address.';
  if (/^read\s+\d+/i.test(line)) return 'esptool reports bytes read from flash.';
  if (/fatal error|\berror\b|failed/i.test(line)) return 'esptool reports a problem. Review the full session log and diagnostic.';
  if (/connected to|^connecting/i.test(line)) return 'esptool reports its connection attempt or connection to the board.';
  return 'Studio has no explanation for this message. Read the original output in the session log.';
}
async function runExplainedTool(args, session, execute, send) {
  session.signal.throwIfAborted();
  const id = randomUUID();
  const description = describeCommand(args);
  send({ type: 'learning-command', id, ...description });
  session.emit(description.command);
  try {
    await execute(args, { ...session, emit(line) {
      session.emit(line);
      send({ type: 'learning-output', id, line: line.slice(0, 2000), explanation: explainOutput(line) });
    } });
    send({ type: 'learning-end', id, status: 'complete' });
  } catch (error) {
    send({ type: 'learning-end', id, status: session.signal.aborted ? 'cancelled' : 'failed' });
    throw error;
  }
}
module.exports = { describeCommand, explainOutput, runExplainedTool };
