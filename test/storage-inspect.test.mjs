import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalStorage } from '../src/channels/shared/document-storage.mjs';
import { inspectTarget, storageGate, switchStorage } from '../plugin-src/host/storage-migration.mjs';

const key = 'dsh-feishu/state.json';
const text = '{"sessions":{"chat":"original"}}';
const marker = 'migration.json';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'inspect-im-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = createLocalStorage(join(root, 'source'));
  const target = createLocalStorage(join(root, 'target'));
  await source.write(key, text);
  const gate = storageGate(source);
  const destination = 'test-prefix';
  const run = (options = {}) => switchStorage({ source, gate, target, destination, activate: async () => {}, ...options });
  const inspect = () => inspectTarget(source, target, destination);
  return { root, source, target, inspect, run, gate };
}

test('inspection classifies an empty prefix without writing and rechecks at commit', async t => {
  const { root, target, inspect, run, gate } = await setup(t);
  assert.deepEqual(await inspect(), { kind: 'empty' });
  assert.deepEqual(await target.inventory(), []);
  assert.deepEqual(await inspectTarget(null, target, 'test-prefix'), { kind: 'offline' });
  await target.write(key, text);
  await writeFile(join(root, 'target', 'foreign.txt'), 'unrelated');
  assert.deepEqual(await inspect(), { kind: 'unknown' });
  await assert.rejects(run(), /STORAGE_CONFLICT/);
  assert.equal(await target.migration.read(marker), null);
  await gate.storage.write(key, text);
});

test('inspection validates existing documents without upgrading a v2 marker', async t => {
  const { target, inspect, run } = await setup(t);
  await run();
  const legacy = JSON.stringify({ ...JSON.parse(await target.migration.read(marker)), version: 2 });
  await target.migration.write(marker, legacy);
  assert.deepEqual(await inspect(), { kind: 'existing', documents: 1 });
  assert.equal(await target.migration.read(marker), legacy);
  await target.write(key, text + ' ');
  await assert.rejects(inspect(), /STORAGE_VERIFY_FAILED/);
  assert.equal(await target.migration.read(marker), legacy);
});

test('interrupted migration requires the same destination, receipt and source contents', async t => {
  const { source, target, inspect, run } = await setup(t);
  await assert.rejects(run({ target: { ...target, write: async () => { throw Error('offline'); } } }), /offline/);
  const raw = await target.migration.read(marker);
  assert.deepEqual(await inspect(), { kind: 'resume' });
  assert.deepEqual(await inspectTarget(source, target, 'other'), { kind: 'incomplete' });
  await source.write(key, '{"sessions":{}}');
  assert.deepEqual(await inspect(), { kind: 'incomplete' });
  await source.write(key, text);
  await source.migration.delete(`outgoing-${JSON.parse(raw).id}.json`);
  assert.deepEqual(await inspect(), { kind: 'incomplete' });
  assert.equal(await target.migration.read(marker), raw);
  assert.equal(await target.read(key), null);
});
