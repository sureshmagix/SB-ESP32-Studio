const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeCommand, explainOutput, runExplainedTool } = require('../command-learning.cjs');

test('explanations follow actual argument boundaries for write, read and export', () => {
  const write = describeCommand(['--chip', 'esp32', '--port', '/dev/serial 1', '--baud', '460800', '--before', 'no-reset', 'write-flash', '--flash-mode', 'dio', '--flash-freq', '40m', '--flash-size', 'detect', '0x10000', '/tmp/my app.bin', '0x20000', '/tmp/data.bin']);
  assert.equal(write.operation, 'write-flash');
  assert.match(write.command, /"\/tmp\/my app\.bin"/);
  assert.equal(write.parts.find(part => part.label === '0x10000').explanation, 'Start address in flash for the following file.');
  assert.match(write.parts.find(part => part.label.includes('my app.bin')).explanation, /preceding flash address/);
  assert.ok(write.parts.some(part => part.label === '--before no-reset'));
  const read = describeCommand(['--after', 'no-reset', 'read-flash', '0x8000', '0x1000', '/tmp/table.bin']);
  assert.match(read.parts.find(part => part.label === '0x1000').explanation, /bytes/);
  const merge = describeCommand(['--chip', 'esp32', 'merge-bin', '--format', 'raw', '-o', '/tmp/output.bin', '0x1000', '/tmp/boot.bin']);
  assert.match(merge.parts.find(part => part.label === 'merge-bin').explanation, /does not write/);
  assert.match(merge.parts.find(part => part.label.startsWith('-o ')).explanation, /output/);
  assert.match(describeCommand(['--mystery']).parts[0].explanation, /not recognized/);
});

test('verification and unfamiliar output are explained without claiming a successful boot', () => {
  assert.match(explainOutput('Hash of data verified.'), /does not confirm the firmware boots/);
  assert.match(explainOutput('some new tool output'), /no explanation/);
  assert.match(explainOutput('A fatal error occurred'), /problem/);
});

test('events use real arguments and output, and preserve failures and cancellation', async () => {
  const events = [], output = [], controller = new AbortController();
  const session = { signal: controller.signal, emit: line => output.push(line) };
  await runExplainedTool(['flash-id'], session, async (args, ctx) => { assert.deepEqual(args, ['flash-id']); ctx.emit('Detected flash size: 4MB'); }, event => events.push(event));
  assert.deepEqual(events.map(event => event.type), ['learning-command', 'learning-output', 'learning-end']);
  assert.equal(events[0].id, events[2].id);
  assert.equal(events[2].status, 'complete');
  assert.deepEqual(output, ['esptool flash-id', 'Detected flash size: 4MB']);
  await assert.rejects(runExplainedTool(['flash-id'], session, async () => { throw new Error('bad connection'); }, event => events.push(event)), /bad connection/);
  assert.equal(events.at(-1).status, 'failed');
  await assert.rejects(runExplainedTool(['flash-id'], session, async () => { controller.abort(); throw new Error('stopped'); }, event => events.push(event)), /stopped/);
  assert.equal(events.at(-1).status, 'cancelled');
});
