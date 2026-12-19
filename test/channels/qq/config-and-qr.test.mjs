import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { deriveQqBotIdentity, QqConfigStore } from '../../../src/channels/qq/config-store.mjs';
import { QqController } from '../../../src/channels/qq/qq-controller.mjs';
import { createQqRpcHandler } from '../../../plugin-src/host/channels/qq/rpc.mjs';
import { QqQrAuth } from '../../../src/channels/qq/qr-auth.mjs';

test('QQ config stores only non-secret bot identity with mode 0600', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const identity = deriveQqBotIdentity('102345678');
  const store = await new QqConfigStore(path).load();
  await store.save({
    ...identity,
    appId: '102345678',
    ownerUserOpenid: 'owner-openid',
    createdAt: '2026-08-15T00:00:00.000Z',
  });
  const document = await readFile(path, 'utf8');
  assert.match(document, /102345678/);
  assert.match(document, /owner-openid/);
  assert.doesNotMatch(document, /appSecret|private-secret/);
  assert.deepEqual(store.get(identity.botId), {
    ...identity,
    consumerMode: 'standalone',
    appId: '102345678',
    ownerUserOpenid: 'owner-openid',
    createdAt: '2026-08-15T00:00:00.000Z',
    connectedAt: null,
  });
});

test('QQ QR wrapper disables console output and identifies DeepSeek Harness', () => {
  let observed;
  const auth = new QqQrAuth({
    start(callbacks, options) {
      observed = { callbacks, options };
      return () => {};
    },
  });
  const callbacks = { onSuccess() {}, onFailure() {} };
  const signal = new AbortController().signal;
  const dispose = auth.start(callbacks, { signal });
  assert.equal(typeof dispose, 'function');
  assert.equal(observed.callbacks, callbacks);
  assert.deepEqual(observed.options, {
    displayQrCodeToConsole: false,
    source: 'deepseek-harness',
    signal,
  });
});

test('QQ voice RPC updates one running bot, validates the full setting and survives rebind', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const configStore = await new QqConfigStore(path).load();
  const runtimes = [];
  const controller = new QqController({
    configStore, qrAuth: { start() {} }, voice: { enabled: true, maxSeconds: 12 },
    credentials: { resolve() {}, set() {}, unset() {} },
    createRuntime: async (args) => {
      runtimes.push(args);
      return { async start() {}, async stop() {} };
    },
  });
  t.after(() => controller.close());
  const rpc = createQqRpcHandler(controller);
  for (const appId of ['qq-voice-a', 'qq-voice-b']) {
    await controller.bindCredentials({ appId, appSecret: 'secret-value' });
  }
  const { botId, voice: readVoice } = runtimes[0];
  assert.deepEqual(readVoice(), { enabled: true, maxSeconds: 12 });
  const voice = { enabled: false, maxSeconds: 30 };
  for (const invalid of [null, [], { enabled: false }, { ...voice, enabled: 'false' },
    { ...voice, secretRef: 'secret' }, ...[0, 61, 2.5, '30'].map(maxSeconds => ({ ...voice, maxSeconds }))]) {
    const bad = await rpc('bot.voice.set', { botId, voice: invalid });
    assert.equal(bad.error.code, 'bad-request');
  }
  assert.equal((await rpc('bot.voice.set', { botId, voice, extra: 1 })).error.code, 'bad-request');
  assert.equal((await rpc('bot.voice.set', { botId: 'unknown', voice })).ok, false);
  assert.equal(configStore.get(botId).voice, undefined);
  const saved = await rpc('bot.voice.set', { botId, voice });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.value.bots[0].voice, voice);
  assert.doesNotMatch(JSON.stringify(saved), /secret-value|ownerUserOpenid|secretRef/);
  assert.equal(runtimes.length, 2);
  assert.deepEqual(readVoice(), voice);
  assert.deepEqual(runtimes[1].voice(), { enabled: true, maxSeconds: 12 });
  await controller.bindCredentials({ appId: 'qq-voice-a', appSecret: 'replacement' });
  assert.deepEqual(runtimes[2].voice(), voice);
  assert.deepEqual((await new QqConfigStore(path).load()).get(botId).voice, voice);
  assert.doesNotMatch(await readFile(path, 'utf8'), /secret-value|replacement/);
});
