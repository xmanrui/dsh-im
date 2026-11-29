import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deriveTelegramBotIdentity, TelegramConfigStore } from '../src/channels/telegram/config-store.mjs';

test('Telegram onboarding marker is durable but never stamps an existing legacy bot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-telegram-onboarding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  let store = await new TelegramConfigStore(path).load();
  const identity = deriveTelegramBotIdentity('12345');
  await store.save({ ...identity, platformId: '12345', name: 'fixture' });
  store = await new TelegramConfigStore(path).load();
  assert.equal(store.get(identity.botId).senderAccessDefault, 'allowlist');
  await store.save({ ...identity, platformId: '12345', name: 'rebound' });
  assert.equal(store.get(identity.botId).senderAccessDefault, 'allowlist');
  // A bot from a pre-upgrade config must retain its old migration semantics,
  // including when credentials/settings are saved again.
  const legacy = JSON.parse(await readFile(path, 'utf8'));
  delete legacy.bots[0].senderAccessDefault;
  await writeFile(path, JSON.stringify(legacy));
  store = await new TelegramConfigStore(path).load();
  assert.equal(Object.hasOwn(store.get(identity.botId), 'senderAccessDefault'), false);
  await store.save({ ...identity, platformId: '12345', name: 'legacy rebound' });
  store = await new TelegramConfigStore(path).load();
  assert.equal(Object.hasOwn(store.get(identity.botId), 'senderAccessDefault'), false);
});
