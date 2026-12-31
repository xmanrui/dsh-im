import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalStorage } from '../src/channels/shared/document-storage.mjs';
import { StateStore } from '../src/channels/feishu/state-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'channel-docs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = createLocalStorage(join(root, 'shared'));
  const path = (home, key) => join(root, home, 'integrations', key);
  return { storage, path };
}

for (const key of ['dsh-feishu/bots/bot1/state.json', 'dsh-feishu/state.json']) {
  test(`restore group binding and dedup from ${key} in a fresh home`, async t => {
    const { storage, path } = await fixture(t);
    const first = await new StateStore(path('a', key), { storage, key }).load();
    await first.setSession('group:oc_1', 'session-1');
    await first.markSeen('om_1');
    const second = await new StateStore(path('b', key), { storage, key }).load();
    assert.equal(second.snapshot().sessions['group:oc_1'], 'session-1');
    assert.ok(second.snapshot().seenMessageIds.includes('om_1'));
    await assert.rejects(access(path('a', key)), { code: 'ENOENT' });
    await second.remove();
    assert.equal(await storage.read(key), null);
  });
}

test('read failures and malformed state cannot turn into writes of empty state', async t => {
  const { storage, path } = await fixture(t);
  const key = 'dsh-feishu/state.json';
  for (const text of ['{', 'null', '{}', '{"sessions":[],"seenMessageIds":[]}']) {
    await storage.write(key, text);
    const state = new StateStore(path('a', key), { storage, key });
    await assert.rejects(state.load());
    await assert.rejects(state.markSeen('om_2'));
    assert.equal(await storage.read(key), text);
  }
  const broken = { ...storage, async read() { throw Object.assign(Error('offline'), { code: 'ENOENT' }); } };
  await assert.rejects(new StateStore(path('b', key), { storage: broken, key }).load(), /offline/);
});
