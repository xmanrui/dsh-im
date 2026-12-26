import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDeliveryAdapter } from '../../../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../../../plugin-src/host/delivery-service.mjs';
import { verifyQqApp } from '../../../src/channels/qq/verify-app.mjs';
import { QqConfigStore, deriveQqBotIdentity } from '../../../src/channels/qq/config-store.mjs';
import {
  ExclusiveInboundConsumers,
  normalizeExternalText,
} from '../../../src/channels/qq/external-consumer.mjs';
import { QqController } from '../../../src/channels/qq/qq-controller.mjs';
import { QqRuntime } from '../../../src/channels/qq/qq-runtime.mjs';

const FINGERPRINT = 'a'.repeat(64);

function rawGroupMessage(overrides = {}) {
  return {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'message-1',
    senderId: 'member-openid',
    senderName: 'Alice',
    groupOpenid: 'group-openid',
    content: 'hello',
    timestamp: '2026-08-15T00:00:00.000Z',
    mentions: [{ id: 'bot-openid', is_you: true, nickname: 'Bot' }],
    ...overrides,
  };
}

test('QQ external text normalization preserves trusted identity, route and mention evidence', () => {
  const event = normalizeExternalText(rawGroupMessage(), {
    botId: 'qq_bot', appId: 'app-id', fingerprint: FINGERPRINT,
  });
  const all = normalizeExternalText(rawGroupMessage({
    mentions: [{ scope: 'all' }], rawEventType: 'GROUP_MESSAGE_CREATE',
    content: 'sanitized', raw: { content: 'original' },
  }), { botId: 'qq_bot', appId: 'app-id', fingerprint: FINGERPRINT });
  assert.equal(all.text, 'original');
  assert.equal(all.mentionedAccount, false);
  assert.deepEqual(all.mentions, []);
  assert.equal(event.version, 1);
  assert.equal(event.channel, 'qq');
  assert.equal(event.eventId, 'message-1');
  assert.equal(event.fingerprint, FINGERPRINT);
  assert.deepEqual(event.actor, { kind: 'user', id: 'member-openid', name: 'Alice' });
  assert.deepEqual(event.conversation, { kind: 'group', id: 'group-openid' });
  assert.deepEqual(event.mentions, [{ id: 'bot-openid', name: 'Bot' }]);
  assert.equal(event.mentionedAccount, true);
  assert.equal(event.at, '2026-08-15T00:00:00.000Z');
  assert.equal(event.text, 'hello');
  assert.deepEqual(event.reply, {
    messageId: 'message-1', conversationId: 'group-openid', actorId: 'member-openid', scope: 'group',
  });
  assert.equal(normalizeExternalText(rawGroupMessage({ senderIsBot: true }), {
    botId: 'qq_bot', appId: 'app-id', fingerprint: FINGERPRINT,
  }), null);
  const dm = normalizeExternalText({
    kind: 'c2c', messageId: 'm2', senderId: 'user-openid', content: 'hi', timestamp: 1790787600,
  }, { botId: 'qq_bot', appId: 'app-id', fingerprint: FINGERPRINT });
  assert.deepEqual(dm.conversation, { kind: 'dm', id: 'user-openid' });
  assert.equal(dm.reply.scope, 'c2c');
  assert.equal(dm.mentionedAccount, false);
  assert.equal(dm.at, '2026-09-30T17:00:00.000Z');
  assert.throws(() => normalizeExternalText(rawGroupMessage({ content: '  ' }), {
    botId: 'qq_bot', appId: 'app-id', fingerprint: FINGERPRINT,
  }), { code: 'invalid-inbound' });
});

test('QQ controller persists exclusive consumption, checks account fingerprints and replies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-external-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const store = await new QqConfigStore(path).load();
  const appId = 'app-external';
  const identity = deriveQqBotIdentity(appId);
  await store.save({ ...identity, appId, ownerUserOpenid: 'owner', consumerMode: 'standalone' });
  const secrets = new Map([[identity.secretRef, 'secret-value']]);
  let verifiedAppId = appId;
  const runtimes = [];
  const controller = new QqController({
    qrAuth: { start() { return () => {}; } },
    credentials: {
      resolve: async (ref) => ({ value: secrets.get(ref) }),
      set: async (ref, value) => { secrets.set(ref, value); },
      unset: async (ref) => { secrets.delete(ref); },
    },
    configStore: store,
    verifyApp: async ({ appId: candidate }) => ({ appId: verifiedAppId, name: 'Verified QQ' }),
    createRuntime: async (args) => {
      const lifetime = new AbortController();
      const status = { ready: false, qqConnectionState: 'idle', harnessReachable: false };
      const runtime = {
        args,
        config: structuredClone(args.config),
        acceptExternal: (event) => args.acceptExternal(event, { signal: lifetime.signal }),
        replyChecked: async (route, text) => ({ sent: true, messageId: `${route.messageId}:${text}` }),
        proactive: [],
        disconnect() { status.qqConnectionState = 'connecting'; },
        get status() { return structuredClone(status); },
        async start() { status.ready = true; status.qqConnectionState = 'connected'; status.harnessReachable = true; },
        async stop() { lifetime.abort(); status.ready = false; status.qqConnectionState = 'idle'; },
        async sendProactiveText(...values) { runtime.proactive.push(values); return { sent: true }; },
      };
      runtimes.push(runtime);
      return runtime;
    },
  });
  t.after(() => controller.close());
  await controller.initialize();
  const info = await controller.describeDeliveryAccount(identity.botId);
  assert.equal(info.version, 1);
  assert.equal(info.botId, identity.botId);
  assert.equal(info.channel, 'qq');
  assert.equal(info.connected, true);
  assert.deepEqual(info.capabilities, ['proactive-text-checked', 'exclusive-text-consumer', 'reply-text-checked']);
  assert.equal(info.account.name, 'Verified QQ');
  const expected = createHash('sha256').update(JSON.stringify({
    provider: 'qq', appId, botId: identity.botId,
  })).digest('hex');
  assert.equal(info.account.fingerprint, expected);

  const seen = [];
  const dispose = await controller.consumeInbound(identity.botId, {
    expectedFingerprint: expected,
    onEvent: async (event, { signal }) => {
      seen.push(event);
      const reply = await controller.replyChecked(identity.botId, event.reply, 'ack', {
        expectedFingerprint: expected, signal,
      });
      assert.equal(reply.sent, true);
      return { accepted: true };
    },
  });
  assert.equal(store.get(identity.botId).consumerMode, 'external-consumer');
  const runtime = runtimes.at(-1);
  assert.equal(runtime.config.consumerMode, 'external-consumer');
  await runtime.acceptExternal(rawGroupMessage());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mentionedAccount, true);
  await assert.rejects(controller.consumeInbound(identity.botId, {
    expectedFingerprint: expected, onEvent: async () => ({ accepted: true }),
  }), { code: 'consumer-conflict' });
  await assert.rejects(controller.replyChecked(identity.botId, seen[0].reply, 'ack', {
    expectedFingerprint: 'b'.repeat(64),
  }), { code: 'account-changed' });
  await controller.sendProactiveText(identity.botId, { kind: 'user', route: { userOpenId: 'owner' } }, 'hello', {
    expectedFingerprint: expected, beforeSend: () => {},
  });
  assert.equal(runtime.proactive.length, 1);
  verifiedAppId = 'another-app';
  await assert.rejects(controller.sendProactiveText(identity.botId, { kind: 'user', route: { userOpenId: 'owner' } }, 'hello', {
    expectedFingerprint: expected, beforeSend: () => {},
  }), { code: 'account-changed' });
  verifiedAppId = appId;
  await assert.rejects(controller.sendProactiveText(identity.botId, { kind: 'user', route: { userOpenId: 'owner' } }, 'hello', {
    expectedFingerprint: expected, beforeSend: () => runtime.disconnect(),
  }), { code: 'bot-not-connected' });
  assert.equal(runtime.proactive.length, 1, 'ready alone is insufficient after a disconnect');
  dispose();
  await assert.rejects(runtime.acceptExternal(rawGroupMessage()), { code: 'consumer-unavailable' });

  await controller.close();
  assert.equal(store.get(identity.botId).consumerMode, 'external-consumer');
  const consumers = new ExclusiveInboundConsumers();
  const release = consumers.register('qq_bot', { fingerprint: expected, onEvent: async () => ({ accepted: true }) });
  assert.throws(() => consumers.register('qq_bot', { fingerprint: expected, onEvent: async () => ({ accepted: true }) }),
    { code: 'consumer-conflict' });
  release();
  assert.throws(() => consumers.signalFor('qq_bot', expected), { code: 'consumer-unavailable' });
});

class FakeBot extends EventEmitter {
  middlewares = [];
  sent = [];
  sendReply = { id: 'sent-message-id' };
  use(value) { this.middlewares.push(value); }
  async start(signal) {
    queueMicrotask(() => this.emit('ready', {}));
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  }
  stop() {}
  async sendText(target, text) {
    this.sent.push({ target, text });
    return this.sendReply;
  }
}

test('QQ runtime dispatches exclusive external messages without starting the native bridge', async (t) => {
  const bot = new FakeBot();
  const accepted = [];
  let typingCalls = 0;
  const runtime = new QqRuntime({
    config: { botId: 'qq_bot', appId: 'app', ownerUserOpenid: 'owner', consumerMode: 'external-consumer' },
    appSecret: 'secret',
    harness: { ensureRunning: async () => true },
    state: {},
    createBot: () => bot,
    typingMiddleware: () => { typingCalls += 1; return () => {}; },
    acceptExternal: async (message, { signal }) => {
      signal.throwIfAborted();
      accepted.push(message);
      return { accepted: true };
    },
  });
  t.after(() => runtime.stop());
  await runtime.start();
  assert.equal(typingCalls, 0);
  assert.equal(bot.middlewares.length, 2);
  const message = rawGroupMessage();
  bot.emit('message', {}, message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(accepted, [message]);

  const replied = await runtime.replyChecked({
    messageId: 'message-1', conversationId: 'group-openid', actorId: 'member-openid', scope: 'group',
  }, 'ack');
  assert.deepEqual(replied, { sent: true, messageId: 'sent-message-id' });
  assert.deepEqual(bot.sent, [{
    target: { scope: 'group', targetId: 'group-openid', msgId: 'message-1' },
    text: 'ack',
  }]);
  await assert.rejects(runtime.replyChecked({
    messageId: 'm', conversationId: 'g', actorId: 'member-openid', scope: 'group',
  }, '  '), { code: 'bad-request' });
  await assert.rejects(runtime.replyChecked({
    messageId: 'message-1', conversationId: 'group-openid', scope: 'group',
  }, 'ack'), { code: 'bad-request' });
  await assert.rejects(runtime.replyChecked({
    messageId: 'm', conversationId: 'other', actorId: 'user', scope: 'c2c',
  }, 'ack'), { code: 'bad-request' });
  assert.equal(bot.sent.length, 1);
  bot.sendReply = undefined;
  await assert.rejects(runtime.replyChecked({
    messageId: 'message-1', conversationId: 'group-openid', actorId: 'member-openid', scope: 'group',
  }, 'ack'), { code: 'reply-result-unknown' });
});

test('QQ verification returns only the app identity and honors cancellation', async () => {
  let calls = 0;
  const options = {
    appId: 'test-app', appSecret: 'test-secret',
    async fetchImpl(url, request) {
      calls++;
      assert.equal(url, 'https://bots.qq.com/app/getAppAccessToken');
      assert.equal(request.method, 'POST');
      assert.deepEqual(JSON.parse(request.body), { appId: 'test-app', clientSecret: 'test-secret' });
      return Response.json({ access_token: 'test-token' });
    },
  };
  assert.deepEqual(await verifyQqApp(options), { appId: 'test-app', name: null });
  await assert.rejects(verifyQqApp({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls, 1);
  await assert.rejects(verifyQqApp({ ...options, fetchImpl: async () => Response.json({}) }), /no access token/);
});

async function serviceFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await new QqConfigStore(join(root, 'config.json')).load();
  const appId = 'test-qq';
  const identity = deriveQqBotIdentity(appId);
  const { botId } = identity;
  await store.save({ ...identity, appId, ownerUserOpenid: 'owner' });
  const runtimes = [];
  const bots = [];
  const controller = new QqController({
    configStore: store, qrAuth: { start() {} },
    credentials: { resolve: async () => ({ value: 'test-value' }), set() {}, unset() {} },
    verifyApp: async () => ({ appId }),
    createRuntime: async (args) => {
      const bot = new FakeBot();
      bots.push(bot);
      const runtime = new QqRuntime({
        ...args, createBot: () => bot, state: {}, harness: { ensureRunning: async () => true },
        logger: { error() {}, warn() {} },
      });
      runtimes.push(runtime);
      return runtime;
    },
  });
  t.after(() => controller.close());
  await controller.initialize();
  const target = { targetId: 'owner', kind: 'user', route: { userOpenId: 'owner' } };
  const service = createDeliveryService();
  const unregister = service.registerAdapter(createDeliveryAdapter({
    channel: 'qq', coreController: controller, stateFor: async () => ({ snapshot: () => ({ sessions: {} }) }),
    workspaces: {
      has: id => id === botId, listBotIds: () => [botId], listDeliveryTargets: () => [target],
    },
  }));
  t.after(unregister);
  const description = await service.describeBot(botId);
  assert.equal(description.connected, true);
  assert.equal(description.channel, 'qq');
  const options = { expectedFingerprint: description.account.fingerprint };
  return { service, controller, store, botId, options, bots, runtimes, target };
}

test('QQ delivery service retains exclusive intake across a queued reconnect and only replies for a live consumer', async (t) => {
  const { service, controller, store, botId, options, bots, target } = await serviceFixture(t);
  const entered = Promise.withResolvers();
  const save = store.save.bind(store);
  const release = Promise.withResolvers();
  store.save = async value => {
    entered.resolve();
    await release.promise;
    return save(value);
  };
  const received = Promise.withResolvers();
  const registering = service.consumeInbound(botId, {
    ...options,
    async onEvent(event) {
      try {
        const result = await service.replyChecked(botId, event.reply, 'ack', options);
        received.resolve({ result, event });
      } catch (error) { received.reject(error); }
      return { accepted: true };
    },
  });
  await entered.promise;
  const reconnecting = controller.reconnectBot(botId);
  release.resolve();
  const dispose = await registering;
  await reconnecting;
  const bot = bots.at(-1);
  assert.equal(bot.middlewares.length, 2);
  bot.emit('message', {}, rawGroupMessage());
  const { event, result } = await received.promise;
  assert.equal(result.sent, true);
  assert.deepEqual(bot.sent[0].target, { scope: 'group', targetId: 'group-openid', msgId: 'message-1' });
  const expectedTargetDigest = createHash('sha256')
    .update(JSON.stringify({ kind: target.kind, route: target.route })).digest('hex');
  await service.sendChecked(botId, 'owner', 'hello', { ...options, expectedTargetDigest });
  assert.deepEqual(bot.sent[1].target, { scope: 'c2c', targetId: 'owner' });
  dispose();
  await assert.rejects(service.replyChecked(botId, event.reply, 'again', options), { code: 'consumer-unavailable' });
  assert.equal(bot.sent.length, 2);
  assert.equal(store.get(botId).consumerMode, 'external-consumer');
});

test('QQ cancellation after persisting exclusive mode stops the old standalone runtime', async (t) => {
  const { service, store, botId, options, controller, runtimes } = await serviceFixture(t);
  const cancellation = new AbortController();
  const save = store.save.bind(store);
  store.save = async value => {
    const result = await save(value);
    cancellation.abort();
    return result;
  };
  await assert.rejects(service.consumeInbound(botId, {
    ...options, signal: cancellation.signal, onEvent: async () => ({ accepted: true }),
  }), { name: 'AbortError' });
  assert.equal(runtimes[0].status.ready, false);
  assert.equal(store.get(botId).consumerMode, 'external-consumer');
  await controller.initialize();
  assert.equal(runtimes.at(-1).status.ready, true);
  assert.equal(await runtimes.at(-1).presentSessionSyncApproval({}, {}), false);
});
