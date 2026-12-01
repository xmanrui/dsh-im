import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  deriveTuituiBotIdentity,
  maskTuituiBotId,
  TuituiConfigStore,
} from '../../../src/channels/tuitui/config-store.mjs';

async function temporaryConfig(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tuitui-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'nested', 'bots.json');
}

test('tuitui identity is derived from the App ID, not the account', () => {
  const digest = createHash('sha256').update('app-123').digest('hex').slice(0, 24);
  assert.deepEqual(deriveTuituiBotIdentity('app-123'), {
    botId: `tuitui_${digest}`,
    tokenRef: `DSH_TUITUI_CREDENTIAL_${digest.toUpperCase()}`,
  });
  assert.throws(() => deriveTuituiBotIdentity('   '), TypeError);
});

test('tuitui masks the App ID without echoing the secret', () => {
  assert.equal(maskTuituiBotId('short'), 'sho•••');
  assert.equal(maskTuituiBotId('abcdef0123456789'), 'abcdef••••6789');
  assert.equal(maskTuituiBotId(''), '推推');
});

test('tuitui config persists the derived identity only, never the secret', async (t) => {
  const path = await temporaryConfig(t);
  const identity = deriveTuituiBotIdentity('app-123');
  const store = await new TuituiConfigStore(path).load();
  await store.save({
    ...identity,
    platformId: 'app-123',
    name: '推推机器人',
    username: 'bot-account',
    createdAt: '2026-11-17T00:00:00.000Z',
    appSecret: 'super-secret',
  });

  const document = await readFile(path, 'utf8');
  assert.doesNotMatch(document, /super-secret|appSecret/);
  assert.match(document, /app-123/);

  const reloaded = await new TuituiConfigStore(path).load();
  assert.deepEqual(reloaded.get(identity.botId), {
    botId: identity.botId,
    platformId: 'app-123',
    tokenRef: identity.tokenRef,
    name: '推推机器人',
    username: 'bot-account',
    createdAt: '2026-11-17T00:00:00.000Z',
    connectedAt: null,
    agentReport: false,
  });
});

test('tuitui agentReport defaults to false and survives unrelated saves', async (t) => {
  const path = await temporaryConfig(t);
  const identity = deriveTuituiBotIdentity('app-123');
  const store = await new TuituiConfigStore(path).load();
  const base = {
    ...identity,
    platformId: 'app-123',
    name: '推推机器人',
    username: 'bot-account',
    createdAt: '2026-11-17T00:00:00.000Z',
  };

  // Omitted means off: the stored bot always carries an explicit boolean.
  await store.save(base);
  assert.equal(store.get(identity.botId).agentReport, false);

  // Explicit true is stored as given, and a later save that omits it keeps it.
  await store.save({ ...base, agentReport: true });
  assert.equal(store.get(identity.botId).agentReport, true);
  await store.save({ ...base, connectedAt: '2026-11-17T01:00:00.000Z' });
  assert.equal(store.get(identity.botId).agentReport, true);

  // A non-boolean is coerced to false rather than persisted verbatim.
  await store.save({ ...base, agentReport: 'yes' });
  assert.equal(store.get(identity.botId).agentReport, false);
});
