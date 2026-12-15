const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Operations } = require('../operations.cjs');
const { merged, image, table, config } = require('./helpers/fixtures.cjs');

async function setup(t, addressed = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-operations-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'release.bin');
  await fs.writeFile(filename, addressed ? image() : merged());
  const events = []; const writes = [];
  let mac = 'aa:bb:cc:dd:ee:01'; let currentTable = table(); let clock = 0;
  const operations = new Operations({ tempRoot: root, now: () => clock,
    send: event => events.push(event), listPorts: async () => [{ path: '/dev/mock' }],
    tool: async (args, session) => {
      session.signal.throwIfAborted();
      if (args.includes('flash-id')) {
        session.emit('Chip type: ESP32-D0WDQ6 (revision v1.0)'); session.emit(`MAC: ${mac}`); session.emit('Detected flash size: 4MB');
      } else if (args.includes('read-flash')) await fs.writeFile(args.at(-1), currentTable);
      else if (args.includes('write-flash')) {
        writes.push({ args, bytes: await fs.readFile(args.at(-1)) });
        session.emit('Writing at 0x00000000 50.0%'); session.emit(`Wrote ${writes.at(-1).bytes.length} bytes`); session.emit('Hash of data verified.');
      } else throw new Error(`Unexpected command ${args}`);
    } });
  const controller = new AbortController(); const lines = [];
  return { operations, filename, events, writes, root, controller,
    session: { signal: controller.signal, emit: line => lines.push(line) },
    input: config(addressed ? { mode: 'addressed', rows: [{ path: filename, offset: '0x10000' }] } : { single: filename }),
    changeDevice: () => { mac = 'aa:bb:cc:dd:ee:02'; },
    changeTable: () => { currentTable = table([{ type: 0, subtype: 0, offset: 0x10000, size: 0x200000, label: 'other' }]); },
    expire: () => { clock = 16 * 60_000; } };
}
test('reviewed plan writes the snapshot, uses reviewed settings, emits progress and is single-use', async t => {
  const ctx = await setup(t); ctx.input.settings.flash_mode = 'dio';
  const plan = await ctx.operations.prepare(ctx.input, ctx.session);
  assert.equal(ctx.writes.length, 0);
  await fs.writeFile(ctx.filename, Buffer.from('changed after review'));
  await ctx.operations.flash(plan.id, ctx.session);
  assert.deepEqual(ctx.writes[0].args, plan.writeArgs);
  assert.deepEqual(ctx.writes[0].bytes, merged());
  assert.ok(ctx.writes[0].args.includes('--flash-mode'));
  assert.ok(ctx.writes[0].args.includes('dio'));
  assert.ok(ctx.events.some(event => event.type === 'progress' && event.overallPercent === 50));
  await assert.rejects(ctx.operations.flash(plan.id, ctx.session), /expired or invalid/);
  assert.equal((await fs.readdir(ctx.root)).filter(name => name.startsWith('sb-plan-')).length, 0);
});
test('device swap between review and write prevents programming', async t => {
  const ctx = await setup(t); const plan = await ctx.operations.prepare(ctx.input, ctx.session);
  ctx.changeDevice(); await assert.rejects(ctx.operations.flash(plan.id, ctx.session), /device changed/); assert.equal(ctx.writes.length, 0);
});
test('app-only plans revalidate the on-device partition table before programming', async t => {
  const ctx = await setup(t, true); const plan = await ctx.operations.prepare(ctx.input, ctx.session);
  ctx.changeTable(); await assert.rejects(ctx.operations.flash(plan.id, ctx.session), /partition table changed/); assert.equal(ctx.writes.length, 0);
});
test('expired and unknown plans cannot write', async t => {
  const ctx = await setup(t); const plan = await ctx.operations.prepare(ctx.input, ctx.session); ctx.expire();
  await assert.rejects(ctx.operations.flash(plan.id, ctx.session), /expired/);
  await assert.rejects(ctx.operations.flash('untrusted-id', ctx.session), /invalid/);
  assert.equal(ctx.writes.length, 0); await ctx.operations.discard();
});
test('malformed firmware and cancellation never write and clean temporary files', async t => {
  const ctx = await setup(t); await fs.writeFile(ctx.filename, Buffer.alloc(0x11000));
  await assert.rejects(ctx.operations.prepare(ctx.input, ctx.session), /partition|header/);
  assert.equal(ctx.operations.prepared, null); assert.equal(ctx.writes.length, 0);
  await fs.writeFile(ctx.filename, merged()); ctx.controller.abort(new Error('operator cancelled'));
  await assert.rejects(ctx.operations.prepare(ctx.input, ctx.session), /operator cancelled/);
  assert.equal((await fs.readdir(ctx.root)).filter(name => name.startsWith('sb-plan-')).length, 0);
});
test('missing port and failed engine prevent programming', async t => {
  const ctx = await setup(t); ctx.operations.listPorts = async () => [];
  await assert.rejects(ctx.operations.prepare(ctx.input, ctx.session), /disconnected/);
  ctx.operations.listPorts = async () => [{ path: '/dev/mock' }];
  ctx.operations.tool = async () => { throw new Error('engine failed'); };
  await assert.rejects(ctx.operations.prepare(ctx.input, ctx.session), /engine failed/); assert.equal(ctx.writes.length, 0);
});

test('a library integrity failure during staging prevents any device operations', async t => {
  const ctx = await setup(t);
  ctx.operations.verifySnapshot = async () => { throw new Error('Library file changed or is damaged.'); };
  await assert.rejects(ctx.operations.prepare(ctx.input, ctx.session), /Library file changed/);
  assert.equal(ctx.writes.length, 0);
  assert.equal(ctx.events.some(event => event.type === 'device'), false);
});

test('direct flash writes validated snapshots without publishing a review plan', async t => {
  const ctx = await setup(t);
  const originalEmit = ctx.session.emit;
  ctx.session.emit = line => {
    originalEmit(line);
    if (line.startsWith('Preflight passed:')) require('node:fs').writeFileSync(ctx.filename, 'changed during direct flash');
  };
  await ctx.operations.flashDirect(ctx.input, ctx.session);
  assert.equal(ctx.writes.length, 1);
  assert.deepEqual(ctx.writes[0].bytes, merged());
  assert.equal(ctx.events.some(event => event.type === 'plan'), false);
  assert.equal(ctx.operations.prepared, null);
  assert.equal((await fs.readdir(ctx.root)).filter(name => name.startsWith('sb-plan-')).length, 0);
});

test('direct flash rejects bad firmware and cleans up when cancelled after preflight', async t => {
  const ctx = await setup(t);
  await fs.writeFile(ctx.filename, Buffer.alloc(0x11000));
  await assert.rejects(ctx.operations.flashDirect(ctx.input, ctx.session), /partition|header/);
  await fs.writeFile(ctx.filename, merged());
  ctx.session.emit = line => { if (line.startsWith('Preflight passed:')) ctx.controller.abort(new Error('operator cancelled')); };
  await assert.rejects(ctx.operations.flashDirect(ctx.input, ctx.session), /operator cancelled/);
  assert.equal(ctx.writes.length, 0); assert.equal(ctx.operations.prepared, null);
  assert.equal((await fs.readdir(ctx.root)).filter(name => name.startsWith('sb-plan-')).length, 0);
});

test('direct flash still rejects a changed board or partition table before writing', async t => {
  for (const change of ['changeDevice', 'changeTable']) {
    const ctx = await setup(t, true);
    ctx.session.emit = line => { if (line.startsWith('Preflight passed:')) ctx[change](); };
    await assert.rejects(ctx.operations.flashDirect(ctx.input, ctx.session), /changed/);
    assert.equal(ctx.writes.length, 0); assert.equal(ctx.operations.prepared, null);
  }
});
