import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeliveryAdapter } from '../../../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../../../plugin-src/host/delivery-service.mjs';
import { createSessionSyncCoordinator } from '../../../plugin-src/host/session-sync-coordinator.mjs';
import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';
import { FeishuRuntime } from '../../../src/channels/feishu/feishu-runtime.mjs';
import { conversationKey, managedTopicKey } from '../../../src/channels/feishu/message-utils.mjs';
import { StateStore } from '../../../src/channels/feishu/state-store.mjs';

const botId = 'bot_one';
const group = managedTopicKey('group:oc_chat', 'om_question');
const dm = managedTopicKey('p2p:ou_owner', 'om_private');
const native = conversationKey({ message: { chat_type: 'group', chat_id: 'oc_chat', thread_id: 'omt_topic' } });
const confirmed = { code: 0, data: { message_id: 'om_answer' } };

// Use the production binding lookup, target validation, event coordinator and
// runtime together. Only the SDK and the bot's workspace directory are fakes.
async function fixture(t, { saved = false, remote = false, mirror = false, timeout = 15000 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-session-topic-'));
  const file = join(dir, 'state.json');
  const state = await new StateStore(file).load();
  const warnings = [], replies = [], creates = [], reads = [], accountLookups = [];
  const logger = { warn: line => warnings.push(line), info() {}, error() {} };
  const message = {
    async create(payload) { creates.push(payload); return confirmed; },
    async reply(payload) { replies.push(payload); return confirmed; },
    async list(payload) { reads.push(payload); return { code: 0, data: { items: [] } }; },
  };
  const runtime = new FeishuRuntime({
    lark: {
      Domain: {}, LoggerLevel: {},
      Client: class { im = { v1: { message } }; },
      EventDispatcher: class { register() { return this; } },
      WSClient: class {
        constructor(options) { this.options = options; }
        async start() { this.options.onReady(); }
        close() {}
      },
    },
    botId, appId: 'app', appSecret: 'fake', ownerOpenIds: ['ou_owner'],
    state, logger, harness: { async ensureRunning() {} }, requestTimeoutMs: timeout,
  });
  await runtime.start();
  const service = createDeliveryService({ logger, unavailableSessionSyncChannels: remote ? ['feishu'] : [] });
  const unregister = service.registerAdapter(createDeliveryAdapter({
    channel: 'feishu',
    workspaces: {
      has: id => id === botId,
      listBotIds: () => [botId],
      listDeliveryTargets: () => saved ? [{ targetId: 'dm', kind: 'user', route: { openId: 'ou_owner' } }] : [],
      listSessionSyncTargets: () => [],
    },
    coreController: {
      sendProactiveText: (_id, ...args) => runtime.sendProactiveText(...args),
      describeDeliveryAccount: async id => { accountLookups.push(id); return { name: 'Test bot' }; },
    },
    stateFor: async () => state,
  }));
  const coordinator = createSessionSyncCoordinator({
    deliveryService: service, logger,
    loadSettings: async () => ({ deliverModelAnswers: true, mirrorUserInput: mirror }),
  });
  t.after(async () => {
    coordinator.close();
    unregister();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function turn(id, source, origin = 'other') {
    for (const event of [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', surfaceOp: 'append', data: { source, content: [{ type: 'text', text: 'input' }] } },
      { type: 'assistant/message', surfaceOp: 'append', data: {
        turn: 1, step: 1, message: { content: [{ type: 'text', text: '**answer**' }] },
      } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]) await coordinator.enqueue(id, event, origin);
  }
  return { state, file, service, turn, message, replies, creates, reads, warnings, unregister, accountLookups };
}

test('Feishu managed topics follow the Session without becoming reusable or interactive targets', async t => {
  const f = await fixture(t, { mirror: true });
  await f.state.setSession(group, 'group');
  await f.state.setSession(dm, 'dm');
  await f.turn('group', { kind: 'subagent-settled', form: 'notice' });
  await f.turn('dm', { kind: 'user' });
  await f.turn('group', { kind: 'user' }, 'im');
  assert.deepEqual(f.replies.map(r => [r.path.message_id, r.data.reply_in_thread, r.data.msg_type]), [
    ['om_question', true, 'interactive'], ['om_private', true, 'text'], ['om_private', true, 'interactive'],
  ]);
  assert.equal(JSON.parse(f.replies[0].data.content).body.elements[0].content, '**answer**');
  assert.equal(JSON.parse(f.replies[1].data.content).text, 'input');
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.accountLookups, [], 'routing must not authenticate just to display a bot name');
  assert.deepEqual((await f.service.listSuggestions(botId)).suggestions, []);
  assert.deepEqual(await f.service.listSessionSyncTargets('dm'), []);
  await assert.rejects(f.service.send(botId, {
    kind: 'session-topic', route: { conversationKey: group, rootMessageId: 'om_question', sessionId: 'group' },
  }, 'forged'), { code: 'invalid-target' });
  assert.equal(f.replies.length, 3);
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.reads, []);
});

for (const keys of [[dm, native], [native, dm]]) {
  test(`implicit sync never guesses a shared Session's topic (${keys[0]} first)`, async t => {
    const f = await fixture(t, { mirror: true });
    for (const key of keys) await f.state.setSession(key, 'shared');
    await f.state.setThreadAnchor(native, 'om_group');
    await f.turn('shared', { kind: 'user' });
    await f.turn('shared', { kind: 'tool-jobs', form: 'notice' });
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.creates, []);
    assert.deepEqual(f.reads, []);
    assert.doesNotMatch(f.warnings.join(' '), /input|answer/);

    await f.state.clearSession(dm);
    await f.turn('shared', { kind: 'user' });
    assert.deepEqual(f.replies.map(r => r.path.message_id), ['om_group', 'om_group']);
  });
}

test('a first Session reply registers the new managed thread for subsequent inbound messages', async t => {
  const f = await fixture(t);
  await f.state.setSession(dm, 'dm');
  f.message.reply = async () => ({ code: 0, data: {
    message_id: 'om_answer', root_id: 'om_private', chat_id: 'oc_direct', thread_id: 'omt_new',
  } });
  await f.turn('dm', { kind: 'user-question-reply' });
  const restored = await new StateStore(f.file).load();
  const root = restored.topicRootFor('omt_new');
  assert.deepEqual(root, { chatId: 'oc_direct', rootMessageId: 'om_private' });
  assert.equal(restored.sessionFor(managedTopicKey('p2p:ou_owner', root.rootMessageId)), 'dm');
  assert.deepEqual(f.creates, []);
});

test('a failed cache write cannot drop a verified reply or repeat an accepted one', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'native');
  await f.state.setSession(group, 'group');
  f.state.setThreadAnchor = f.state.setTopic = async () => { throw new Error('disk full'); };
  f.message.list = async () => ({ code: 0, data: {
    items: [{ message_id: 'om_first', chat_id: 'oc_chat', thread_id: 'omt_topic' }],
  } });
  f.message.reply = async request => {
    f.replies.push(request);
    const root = request.path.message_id;
    return { code: 0, data: {
      message_id: 'om_answer', root_id: root, chat_id: 'oc_chat',
      thread_id: root === 'om_first' ? 'omt_topic' : 'omt_managed',
    } };
  };
  await f.turn('native', { kind: 'schedule' });
  await f.turn('group', { kind: 'schedule' });
  assert.deepEqual(f.replies.map(r => r.path.message_id), ['om_first', 'om_question']);
  assert.deepEqual(f.creates, []);
});

test('Feishu native threads persist an admitted reply anchor without claiming the thread as managed', async t => {
  const f = await fixture(t, { saved: true });
  const bridge = new FeishuHarnessBridge({
    client: { im: { v1: { message: f.message } } }, channel: {}, state: f.state,
    harness: { async ensureRunning() {} }, status: {}, allowedSenderOpenIds: new Set(['ou_owner']),
    logger: { warn() {}, info() {}, error() {} },
  });
  const inbound = (id, root, actor = 'ou_owner') => bridge.accept({
    sender: { sender_type: 'user', sender_id: { open_id: actor } },
    message: {
      message_id: id, root_id: root, chat_id: 'oc_chat', chat_type: 'group', thread_id: 'omt_topic',
      message_type: 'text', content: JSON.stringify({ text: '/help' }),
    },
  });
  await inbound('om_first');
  await bridge.waitForIdle();
  assert.equal(f.state.threadAnchorFor(native), 'om_first');
  await inbound('om_next', 'om_root');
  await inbound('om_ignored', 'om_attacker', 'ou_ignored');
  await bridge.waitForIdle();
  await f.state.setSession(native, 'native');
  const reloaded = await new StateStore(f.file).load();
  assert.equal(reloaded.threadAnchorFor(native), 'om_root');
  assert.equal(reloaded.topicRootFor('omt_topic'), null);
  f.replies.length = 0;
  await f.turn('native', { kind: 'schedule' });
  assert.deepEqual(f.replies.map(r => [r.path.message_id, r.data.reply_in_thread]), [['om_root', true]]);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.creates, []);
});

test('Feishu legacy thread bindings recover one verified anchor and never reply to the thread ID', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'native');
  const item = { chat_id: 'oc_chat', thread_id: 'omt_topic', message_id: 'om_child', root_id: 'om_root' };
  f.message.list = async ({ params }) => {
    f.reads.push(params);
    return { code: 0, data: { items: [item] } };
  };
  await f.turn('native', { kind: 'user-question-reply' });
  assert.deepEqual(await f.service.deliverSessionText('native', 'echo'), { sent: true });
  assert.deepEqual(f.reads, [{
    container_id_type: 'thread', container_id: 'omt_topic', sort_type: 'ByCreateTimeAsc', page_size: 1,
  }]);
  assert.deepEqual(f.replies.map(r => r.path.message_id), ['om_root', 'om_root']);
  assert.equal((await new StateStore(f.file).load()).threadAnchorFor(native), 'om_root');
  assert.deepEqual(f.creates, []);
});

test('Feishu missing, untrusted and malformed topic routes stay unroutable, with no chat fallback', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'native');
  for (const override of [{ deleted: true }, { chat_id: 'oc_other' }, { thread_id: 'omt_other' }, { message_id: 'bad' }]) {
    const item = { chat_id: 'oc_chat', thread_id: 'omt_topic', message_id: 'om_first', ...override };
    f.message.list = async () => ({ code: 0, data: { items: [item] } });
    assert.deepEqual(await f.service.deliverSessionText('native', 'private'), { sent: false, reason: 'unroutable' });
  }
  f.message.list = async () => { throw new Error('permission denied'); };
  await f.turn('native', { kind: 'schedule' });
  assert.equal(f.state.threadAnchorFor(native), null);
  for (const key of [group + ':extra', group + ' ', group + '\n', group + '/x', group + 'a'.repeat(512),
    'group:oc_chat:managed:', 'group:oc_chat:managed:omt_topic', 'p2p:old:managed:om_root',
    'p2p:ou_user:thread:omt_topic', 'group:oc_chat:other:om_root']) {
    await f.state.setSession(key, key);
    assert.deepEqual(await f.service.deliverSessionText(key, 'private'), { sent: false, reason: 'unroutable' });
  }
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.replies, []);
  assert.doesNotMatch(f.warnings.join(' '), /private|answer/);
});

test('Feishu rechecks the binding after an asynchronous thread lookup', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'old');
  f.message.list = async () => {
    await f.state.setSession(native, 'replacement');
    return { code: 0, data: { items: [{ chat_id: 'oc_chat', thread_id: 'omt_topic', message_id: 'om_root' }] } };
  };
  assert.deepEqual(await f.service.deliverSessionText('old', 'late'), { sent: false, reason: 'unbound' });
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.creates, []);
});

test('an implicit topic reply rechecks uniqueness after resolving its thread', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'old');
  f.message.list = async () => {
    await f.state.setSession(dm, 'old');
    return { code: 0, data: { items: [{ chat_id: 'oc_chat', thread_id: 'omt_topic', message_id: 'om_root' }] } };
  };
  const result = await f.service.deliverSessionText('old', 'late');
  assert.equal(result.sent, false);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.creates, []);
});

test('Feishu remote Harness routes cannot opt into local Session topic delivery', async t => {
  const f = await fixture(t, { remote: true });
  await f.state.setSession(group, 'remote');
  await f.turn('remote', { kind: 'schedule' });
  assert.deepEqual(f.creates, []);
  assert.deepEqual(f.replies, []);
});

test('Feishu uncertain topic replies never create a second message', async t => {
  const f = await fixture(t, { timeout: 50 });
  await f.state.setSession(group, 'topic');
  for (const response of [
    () => new Promise(() => {}),
    () => { throw new Error('disconnected'); },
    () => ({ code: 0, data: {} }),
    () => ({ code: 0, data: { message_id: 'om_answer', chat_id: 'oc_wrong' } }),
  ]) {
    f.message.reply = async request => { f.replies.push(request); return response(); };
    await f.turn('topic', { kind: 'schedule' });
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies.pop().data.msg_type, 'interactive');
    assert.match(f.warnings.pop(), /send-result-unknown/);
  }
  assert.deepEqual(f.creates, []);
});

test('Feishu cancellation during a thread lookup prevents a late reply', async t => {
  const f = await fixture(t);
  await f.state.setSession(native, 'native');
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.message.list = () => { started.resolve(); return pending.promise; };
  const sent = f.service.deliverSessionText('native', 'cancelled');
  await started.promise;
  f.unregister();
  await assert.rejects(sent, { code: 'cancelled' });
  pending.resolve({ code: 0, data: { items: [{ chat_id: 'oc_chat', thread_id: 'omt_topic', message_id: 'om_root' }] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.creates, []);
});

test('only a definite card rejection may retry once as text, still inside the same topic', async t => {
  const f = await fixture(t);
  await f.state.setSession(group, 'topic');
  f.message.reply = async request => {
    f.replies.push(request);
    if (request.data.msg_type === 'interactive') throw Object.assign(new Error('card rejected'), {
      response: { data: { code: 230099 } },
    });
    return confirmed;
  };
  await f.turn('topic', { kind: 'schedule' });
  assert.deepEqual(f.replies.map(r => [r.path.message_id, r.data.reply_in_thread, r.data.msg_type]), [
    ['om_question', true, 'interactive'], ['om_question', true, 'text'],
  ]);
  for (const code of [230049, 230027, 230020]) {
    f.replies.length = 0;
    f.message.reply = async request => { f.replies.push(request); return { code }; };
    await f.turn('topic', { kind: 'schedule' });
    assert.equal(f.replies.length, 1, String(code));
  }
  assert.deepEqual(f.creates, []);
});

test('a failed topic reply cannot follow a rebound Session onto the main chat', async t => {
  const f = await fixture(t);
  await f.state.setSession(group, 'topic');
  f.message.reply = async request => {
    f.replies.push(request);
    await f.state.clearSession(group);
    await f.state.setSession('group:oc_chat', 'topic');
    return { code: 230099 };
  };
  await f.turn('topic', { kind: 'schedule' });
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.creates, []);
});
