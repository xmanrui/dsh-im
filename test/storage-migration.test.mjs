import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalStorage } from '../src/channels/shared/document-storage.mjs';

const a = 'dsh-feishu/state.json';
const b = 'dsh-weixin/accounts/test/state.json';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = createLocalStorage(join(root, 'source'));
  const target = createLocalStorage(join(root, 'target'));
  await source.write(a, '{"sessions":{"chat":"1"}}\n');
  await source.write(b, '{"sessions":{},"contextTokens":{"x":"private"}}');
  await writeFile(join(root, 'source', 'dsh-feishu', 'history.sqlite'), 'private');
  const api = await import('../plugin-src/host/storage-migration.mjs');
  const gate = api.storageGate(source);
  let active = source;
  const run = async (overrides = {}) => {
    await api.switchStorage({ source, target, gate, activate: async s => { active = s; }, ...overrides });
    if (!overrides.attach) return;
    const before = await active.read(a);
    const oldStorage = gate.storage;
    await assert.rejects(oldStorage.write(a, '{"sessions":{"chat":"stale"}}'), /STORAGE_FROZEN/);
    await assert.rejects(oldStorage.delete(a), /STORAGE_FROZEN/);
    assert.equal(await active.read(a), before);
    // Subsequent checks exercise the new Host after restart, not the stale instance.
    const restarted = api.storageGate(active, { requireMarker: true });
    Object.assign(gate, restarted);
    assert.equal(await gate.storage.read(a), before);
    await assert.rejects(oldStorage.delete(a), /STORAGE_FROZEN/);
  };
  return { root, source, target, gate, run, active: () => active };
}

async function destination(t, kind) {
  const f = await fixture(t);
  const { mkdir, symlink } = await import('node:fs/promises');
  const dir = join(f.root, 'target');
  if (kind === 'local') {
    await mkdir(dir);
    return { ...f, foreign: () => writeFile(join(dir, 'foreign.json'), '{}'),
      link: () => symlink(join(f.root, 'source'), join(dir, 'outside')) };
  }
  const { createOperatorStorage } = await import('../src/channels/shared/document-storage.mjs');
  const objects = new Map([['isolated-other/foreign.json', Buffer.from('{}')]]);
  const target = createOperatorStorage({
    async lister(prefix) {
      assert.ok(prefix.startsWith('isolated/'));
      const paths = [...objects.keys()];
      return { next() { const path = paths.shift(); return path ? { path: () => path } : null; } };
    },
    async read(key) {
      if (!objects.has(key)) throw Object.assign(Error('missing'), { code: 'NotFound' });
      return objects.get(key);
    },
    async write(key, bytes) { objects.set(key, bytes); },
    async delete(key) { objects.delete(key); },
  }, 'isolated');
  return { ...f, target, foreign: () => objects.set('isolated/foreign.json', Buffer.from('{}')) };
}

for (const kind of ['local', 'operator']) {
  test(`${kind}: reject unlisted objects before copying or attaching`, async t => {
    const { source, target, run, active, foreign, link } = await destination(t, kind);
    await foreign();
    assert.deepEqual(await target.list(), []);
    await assert.rejects(run({ target }), /CONFLICT/);
    assert.equal(active(), source);
    assert.deepEqual(await target.inventory(), ['foreign.json']);
    if (link) {
      await link();
      await assert.rejects(target.inventory(), /UNSAFE/);
    }
    const clean = await destination(t, kind);
    await assert.rejects(clean.run({ target: { ...clean.target, inventory: undefined } }), /INVENTORY/);
    await clean.run({ target: clean.target });
    await clean.foreign();
    await assert.rejects(clean.run({ target: clean.target, attach: true }), /CONFLICT/);
  });

  test(`${kind}: missing or corrupt completion marker blocks mutations after migration, attach and restart`, async t => {
    const { gate, target, run } = await destination(t, kind);
    const { storageGate } = await import('../plugin-src/host/storage-migration.mjs');
    await gate.storage.write(a, '{"sessions":{}}');
    await run({ target });
    const other = await fixture(t);
    await other.run({ target, attach: true });
    const failed = await fixture(t);
    await assert.rejects(run({ source: target, target: failed.target, activate: async () => { throw Error('reload'); } }), /reload/);
    const original = await target.read(a);
    const marker = 'migration.json';
    const raw = await target.migration.read(marker);
    await target.migration.delete(marker);
    for (const g of [gate, other.gate, storageGate(target, { requireMarker: true })]) {
      await assert.rejects(g.storage.write(a, '{}'), /INCOMPLETE/);
      await assert.rejects(g.storage.write(b, '{"sessions":{},"contextTokens":{"x":"private"}}'), /INCOMPLETE/);
      await assert.rejects(g.storage.delete(a), /INCOMPLETE/);
    }
    await target.migration.write(marker, '{');
    await assert.rejects(gate.storage.delete(a), /INCOMPLETE/);
    assert.equal(await target.read(a), original);
    assert.equal(await target.read(b), '{"sessions":{}}');
    await target.migration.write(marker, raw);
    await gate.storage.write(a, original);
  });
}

test('second write fails, only original source resumes, explicit attach after completion', async t => {
  const { source, target, run, active, gate } = await fixture(t);
  const original = await source.read(b);
  await assert.rejects(run({ target: { ...target, write: (k, v) => {
    if (k === b) throw Error('offline');
    return target.write(k, v);
  } } }), /offline/);
  assert.equal(active(), source);
  assert.equal(await source.read(b), original);
  await gate.storage.write(b, original);
  await assert.rejects(run({ attach: true }));
  await assert.rejects(run({ source: createLocalStorage(join(tmpdir(), 'missing-' + crypto.randomUUID())) }));
  await run();
  assert.equal(active(), target);
  assert.equal(await target.read(a), await source.read(a));
  assert.deepEqual(JSON.parse(await target.read(b)), { sessions: {} });
  assert.deepEqual(await target.list(), [a, b]);
  await assert.rejects(run());
  await run({ attach: true });
});

test('reject foreign objects, secrets and verification mismatch', async t => {
  const { source, target, run, active } = await fixture(t);
  await target.write(a, '{}');
  await assert.rejects(run(), /CONFLICT/);
  await target.delete(a);
  await source.write('dsh-feishu/config.json', '{"bots":[{"secretAccessKey":"private"}]}');
  await assert.rejects(run(), /PRIVATE/);
  await source.delete('dsh-feishu/config.json');
  await assert.rejects(run({ target: { ...target, write: k => target.write(k, '{}') } }), /VERIFY/);
  assert.equal(active(), source);
  await assert.rejects(run({ attach: true }));
});

test('freeze synchronously, drain admitted operations, recover on activation failure', async t => {
  const { source, target, run, gate } = await fixture(t);
  const pending = Promise.withResolvers();
  const write = gate.enqueue(async () => { await pending.promise; await source.write(a, '{"sessions":{}}'); });
  const switching = run({ activate: async () => { throw Error('reload'); } });
  await assert.rejects(gate.storage.delete(a), /FROZEN/);
  assert.deepEqual(await target.list(), []);
  pending.resolve();
  await write;
  await assert.rejects(switching, /reload/);
  assert.equal(await target.read(a), '{"sessions":{}}');
  await gate.storage.delete(a);
  assert.equal(await source.read(a), null);
});

test('complete marker is verified before reload; attach detects lost and changed documents', async t => {
  const { source, target, run, gate } = await fixture(t);
  const marker = () => target.migration.read('migration.json');
  await run({ destination: 'private-endpoint', activate: async () => {
    const raw = await marker();
    assert.equal(JSON.parse(raw).phase, 'complete');
    assert.doesNotMatch(raw, /private/);
    assert.deepEqual(JSON.parse(raw).files.map(f => f.key), [a, b]);
    assert.equal(await gate.storage.read(b), await source.read(b));
  } });
  const text = await target.read(a);
  const stable = await marker();
  assert.equal(JSON.parse(stable).version, 3);
  await target.migration.write('migration.json', JSON.stringify({ ...JSON.parse(stable), version: 2 }));
  await target.delete(a);
  await assert.rejects(run({ attach: true }), /VERIFY/);
  await target.write(a, text + ' ');
  await assert.rejects(run({ attach: true }), /VERIFY/);
  await target.write(a, text);
  await run({ attach: true });
  assert.equal(await marker(), stable);
  await target.write(a, '{');
  await assert.rejects(run({ attach: true }), /VERIFY/);
  await target.write(a, text);
  await gate.storage.write(a, '{"sessions":{"chat":"next"}}');
  await gate.storage.delete(b);
  await run({ attach: true });
  assert.equal(JSON.parse(await gate.storage.read(a)).sessions.chat, 'next');
  assert.ok(await source.read(b));
});

test('a second migration preserves the first target as an attachable source', async t => {
  const { target, run } = await fixture(t);
  const next = await fixture(t);
  await run();
  const before = await target.migration.read('migration.json');
  await run({ source: target, target: next.target });
  assert.equal(await target.migration.read('migration.json'), before);
  await next.run({ target, attach: true });
});

test('reject foreign probe objects and invalid markers even with no documents', async t => {
  const { target, run } = await fixture(t);
  await target.probe.write('unknown.json', '{}');
  await assert.rejects(run(), /CONFLICT/);
  await target.probe.delete('unknown.json');
  await target.migration.write('migration.json', 'null');
  await assert.rejects(run(), /CONFLICT/);
});

test('reload failure rolls back staged settings; no credentials enter gated shared writes', async t => {
  const { source, target, run, gate } = await fixture(t);
  let configured = source;
  await assert.rejects(run({
    activate: async value => { configured = value; throw Error('reload'); },
    rollback: async value => { configured = value; },
  }), /reload/);
  assert.equal(configured, source);
  await run({ attach: true });
  await gate.storage.write(b, await source.read(b));
  assert.doesNotMatch(await target.read(b), /private/);
  await assert.rejects(gate.storage.write('dsh-feishu/config.json', '{"apiKey":"private"}'), /PRIVATE/);
});

test('a later write corrupting a previously verified object prevents activation', async t => {
  const { source, target, run, active } = await fixture(t);
  await assert.rejects(run({ target: { ...target, async write(key, value) {
    await target.write(key, value);
    if (key === b) await target.write(a, '{"sessions":{}}');
  } } }), /VERIFY/);
  assert.equal(active(), source);
  await assert.rejects(run({ attach: true }), /INCOMPLETE/);
});
