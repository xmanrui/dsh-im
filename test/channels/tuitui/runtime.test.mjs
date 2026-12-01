import assert from 'node:assert/strict';
import test from 'node:test';

import { createAccessPolicy } from '../../../src/channels/shared/access-policy.mjs';
import {
  normalizeTuituiAction,
  normalizeTuituiEvent,
  TuituiBotClient,
  TuituiRuntime,
} from '../../../src/channels/tuitui/tuitui-runtime.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function eventually(predicate, message, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

function stateFixture() {
  const sessions = new Map();
  const seen = new Set();
  return {
    seen,
    state: {
      sessionFor: (key) => sessions.get(key) ?? null,
      async setSession(key, sessionId) { sessions.set(key, sessionId); return true; },
      async clearSession(key) { sessions.delete(key); },
      hasSeen: (messageId) => seen.has(messageId),
      async markSeen(messageId) { seen.add(messageId); },
      async unmarkSeen(messageId) { return seen.delete(messageId); },
    },
  };
}

function harnessFixture(answers = ['answer']) {
  const asks = [];
  const pending = [...answers];
  return {
    asks,
    harness: {
      ensureRunning: async () => true,
      async createSession() { return 'session-tuitui'; },
      sessionExists: async () => true,
      async ask(_sessionId, text) {
        asks.push(text);
        return pending.shift() ?? 'answer';
      },
    },
  };
}

/** Minimal stand-in for the SDK client: only the surface the adapter touches. */
function sdkClient({ connected = true } = {}) {
  const sent = [];
  const calls = { files: [], cards: [], recalls: [], reactions: [] };
  let subscription;
  return {
    sent,
    calls,
    get subscription() { return subscription; },
    to: {
      uid: (uid) => ({ uid }),
      account: (account) => ({ account }),
      group: (groupId) => ({ groupId }),
    },
    im: {
      async sendText(payload) {
        sent.push(payload);
        return { msgid: `sent-${sent.length}` };
      },
      async sendFile(payload) {
        calls.files.push(payload);
        return { msgid: 'file-1' };
      },
      async sendInteractive(payload) {
        calls.cards.push(payload);
        return { msgid: 'card-1' };
      },
      async modifyInteractive(payload) { calls.cards.push(payload); },
      async recall(payload) { calls.recalls.push(payload); },
      async emojiReaction(payload) { calls.reactions.push(payload); },
    },
    property: { async info() { return { account: 'bot-account', name: '推推机器人' }; } },
    agent: { report: { message_received() {} }, contextFromMessage: (body) => body },
    event: {
      subscribe(options) {
        subscription = { options, unsubscribe() { subscription.unsubscribed = true; } };
        if (connected) queueMicrotask(() => options.onConnected?.());
        return subscription;
      },
      getDetailedMessageMedia: () => [],
      renderMessageBody: (data) => data.text ?? '',
    },
  };
}

function runtimeFixture(overrides = {}) {
  const client = overrides.client ?? sdkClient();
  const fixture = stateFixture();
  const harness = harnessFixture(overrides.answers);
  const runtime = new TuituiRuntime({
    config: { botId: 'tuitui_bot', platformId: 'app-1', ...overrides.config },
    token: overrides.token ?? 'app-1:secret',
    harness: harness.harness,
    state: fixture.state,
    logger: { warn() {}, error() {}, debug() {} },
    createClient: () => client,
    fetchImpl: async () => assert.fail('no attachment may be fetched during acceptance'),
    ...overrides.runtime,
  });
  return { runtime, client, state: fixture.state, asks: harness.asks };
}

function chatEvent(overrides = {}) {
  return {
    event: 'group_chat',
    uid: 'member-1',
    group_id: 'group-9',
    user_account: 'member-account',
    user_name: 'Ada',
    group_name: 'Dev group',
    data: { msgid: 'msg-1', text: '你好', at_me: true },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// normalizeTuituiEvent
// ---------------------------------------------------------------------------

test('tuitui normalizes a single chat as a direct conversation', () => {
  const message = normalizeTuituiEvent({
    event: 'single_chat',
    uid: 'user-1',
    user_account: 'user-account',
    user_name: 'Ada',
    data: { msgid: 'msg-1', text: 'hi' },
  });
  assert.equal(message.kind, 'direct');
  assert.equal(message.conversationId, 'user-1');
  assert.equal(message.messageId, 'msg-1');
  assert.equal(message.senderId, 'user-1');
  assert.equal(message.senderAlternateId, 'user-account');
  assert.equal(message.senderIsBot, false);
  assert.equal(message.addressed, true);
  assert.equal(message.content, 'hi');
  assert.equal(message.plainText, true);
  assert.deepEqual(message.images, []);
  assert.deepEqual(message.files, []);
  // Direct reactions address the account, never a bare uid.
  assert.deepEqual(message.reactionTarget, {
    kind: 'direct', account: 'user-account', messageId: 'msg-1',
  });
  assert.deepEqual(message.contextSource(), {
    senderName: 'Ada', conversationTitle: undefined, chatId: 'user-1',
  });
});

test('tuitui isolates a group conversation per member and only answers when mentioned', () => {
  const message = normalizeTuituiEvent(chatEvent());
  assert.equal(message.kind, 'group');
  assert.equal(message.conversationId, 'group-9:member-1');
  assert.equal(message.addressed, true);
  assert.deepEqual(message.reactionTarget, {
    kind: 'group', groupId: 'group-9', messageId: 'msg-1',
  });
  assert.equal(message.contextSource().conversationTitle, 'Dev group');
  assert.equal(message.contextSource().chatId, 'group-9');

  const unmentioned = normalizeTuituiEvent(chatEvent({
    data: { msgid: 'msg-2', text: '旁听', at_me: false },
  }));
  assert.equal(unmentioned.addressed, false);
});

test('tuitui drops events it cannot attribute and marks bot senders', () => {
  for (const body of [
    null,
    { event: 'other_event', uid: 'u', data: { msgid: 'm' } },
    { event: 'single_chat', data: { msgid: 'm' } },
    { event: 'single_chat', uid: 'u' },
    { event: 'single_chat', uid: 'u', data: { text: 'no id' } },
    // A group event without a group id has no conversation to belong to.
    { event: 'group_chat', uid: 'u', data: { msgid: 'm' } },
    chatEvent({ uid: '   ' }),
  ]) {
    assert.equal(normalizeTuituiEvent(body), null, JSON.stringify(body));
  }

  const bot = normalizeTuituiEvent(chatEvent({ user_is_bot: true }));
  assert.equal(bot.senderIsBot, true);
});

test('tuitui keeps attachment downloads lazy and HTTPS-only', async () => {
  const fetched = [];
  const message = normalizeTuituiEvent(chatEvent(), {
    media: [
      { url: 'https://cdn.example.com/a.png', mimeType: 'image/png', name: 'a.png' },
      { url: 'http://cdn.example.com/b.pdf', mimeType: 'application/pdf' },
      { url: 'https://cdn.example.com/c.pdf', mimeType: 'application/pdf', name: 'c.pdf' },
    ],
    fetchImpl: async (url) => { fetched.push(url); throw new Error('unused'); },
  });
  assert.equal(fetched.length, 0, 'nothing is downloaded during normalization');
  assert.equal(message.plainText, false);
  assert.equal(message.images.length, 1);
  assert.equal(message.images[0].name, 'a.png');
  // The plain-HTTP attachment is dropped rather than fetched.
  assert.equal(message.files.length, 1);
  assert.equal(message.files[0].name, 'c.pdf');
});

test('tuitui forwards a quoted message as a reply reference', () => {
  const message = normalizeTuituiEvent(chatEvent({
    data: {
      msgid: 'msg-1',
      text: 'reply',
      at_me: true,
      ref: { msgid: 'quoted-1', uid: 'other', user_name: 'Bob', text: 'earlier', file: { name: 'x' } },
    },
  }));
  assert.deepEqual(message.replyTo, {
    messageId: 'quoted-1',
    authorId: 'other',
    authorName: 'Bob',
    content: 'earlier',
    attachments: [{ kind: 'file' }],
  });
});

// ---------------------------------------------------------------------------
// normalizeTuituiAction
// ---------------------------------------------------------------------------

test('tuitui reads an interactive press from either action slot', () => {
  const fromAction = normalizeTuituiAction({
    event: 'interactive_action',
    group_id: 'group-9',
    data: {
      msgid: 'card-msg',
      user: { uid: 'member-1', account: 'member-account', name: 'Ada' },
      action: [{ value: { kind: 'q', nonce: 'n', questionIndex: 0, optionIndex: 1 } }],
    },
  });
  assert.equal(fromAction.kind, 'group');
  assert.equal(fromAction.conversationId, 'group-9:member-1');
  assert.deepEqual(fromAction.data, { kind: 'q', nonce: 'n', questionIndex: 0, optionIndex: 1 });
  assert.equal(fromAction.callbackQueryId, 'card-msg');
  assert.equal(fromAction.replyTarget.groupId, 'group-9');

  const fromValue = normalizeTuituiAction({
    event: 'interactive_action',
    uid: 'user-1',
    data: { msgid: 'card-2', value: { kind: 'q' } },
  });
  assert.equal(fromValue.kind, 'direct');
  assert.equal(fromValue.conversationId, 'user-1');
});

test('tuitui drops an interactive press it cannot attribute', () => {
  for (const body of [
    null,
    { event: 'single_chat' },
    { event: 'interactive_action' },
    { event: 'interactive_action', data: { msgid: 'm' } },
    { event: 'interactive_action', uid: 'u', data: {} },
  ]) {
    assert.equal(normalizeTuituiAction(body), null);
  }
});

// ---------------------------------------------------------------------------
// TuituiBotClient
// ---------------------------------------------------------------------------

test('tuitui quotes only the first text chunk and reports every provider id', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  const result = await bot.sendText(
    { kind: 'group', groupId: 'group-9', messageId: 'source-1' },
    'a'.repeat(4_001),
  );
  assert.equal(client.sent.length, 2);
  assert.deepEqual(client.sent[0], {
    to: { groupId: 'group-9' }, text: 'a'.repeat(4_000), referenceMessageId: 'source-1',
  });
  assert.deepEqual(client.sent[1], { to: { groupId: 'group-9' }, text: 'a' });
  assert.deepEqual(result, { providerMessageIds: ['sent-1', 'sent-2'] });
});

test('tuitui prefers the account over the uid for direct targets', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  await bot.sendText({ kind: 'direct', uid: 'user-1', account: 'user-account' }, 'hi');
  assert.deepEqual(client.sent[0].to, { account: 'user-account' });
});

test('tuitui sends a markdown delivery as one message and a plain one unchanged', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  await bot.sendDelivery({ kind: 'direct', uid: 'u' }, {
    kind: 'text', text: '# 标题\n\n正文', format: 'markdown',
  });
  assert.equal(client.sent.length, 1);
  assert.match(client.sent[0].text, /^# 标题/);
  await bot.sendDelivery({ kind: 'direct', uid: 'u' }, {
    kind: 'text', text: '纯文本', format: 'plain',
  });
  assert.equal(client.sent.at(-1).text, '纯文本');
});

test('tuitui uploads files and treats images as files', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  const bytes = new Uint8Array([1, 2, 3]);
  await bot.sendFile({ kind: 'group', groupId: 'g' }, {
    bytes, fileName: 'report.pdf', mediaType: 'application/pdf',
  });
  assert.deepEqual(client.calls.files[0], {
    to: { groupId: 'g' },
    source: { data: bytes, filename: 'report.pdf', contentType: 'application/pdf' },
  });
  await bot.sendImage({ kind: 'direct', account: 'acc' }, { bytes, fileName: 'a.png' });
  assert.deepEqual(client.calls.files[1].source, {
    data: bytes, filename: 'a.png', contentType: 'application/octet-stream',
  });
});

test('tuitui builds a native card and remembers it for a later edit', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  const sent = await bot.sendInteractionCard({ kind: 'direct', account: 'acc' }, {
    text: '选一个\n第二行',
    markup: {
      inline_keyboard: [[
        { text: 'A', callback_data: 'a' },
        { text: 'B', callback_data: 'b' },
      ]],
    },
  });
  assert.deepEqual(sent, { providerMessageIds: ['card-1'] });
  const card = client.calls.cards[0].interactive;
  assert.deepEqual(card.head, { text: '选一个' });
  assert.match(card.body.content, /选一个\n第二行/);
  assert.deepEqual(card.action, [
    { text: 'A', name: 'dsh-0', value: 'a' },
    { text: 'B', name: 'dsh-1', value: 'b' },
  ]);

  // A card press edits the remembered body without resending the heading.
  await bot.updateInteractionCard({ kind: 'direct', account: 'acc' }, 'card-1', {
    text: '已选择 A',
  });
  const update = client.calls.cards.at(-1);
  assert.deepEqual(update.to, { account: 'acc' });
  assert.equal(update.messageId, 'card-1');
  assert.deepEqual(update.interactive.head, { text: '选一个' });
  assert.equal(update.interactive.body.content, '已选择 A');
});

test('tuitui refuses to edit, recall or react without an account or group', async () => {
  const bot = new TuituiBotClient({ client: sdkClient() });
  for (const operation of [
    () => bot.updateInteractionCard({ kind: 'direct', uid: 'u' }, 'm', { text: 'x' }),
    () => bot.deleteMessage({ kind: 'direct', uid: 'u' }, 'm'),
    () => bot.addReaction({ kind: 'direct', uid: 'u', messageId: 'm' }, '👍'),
    () => bot.removeReaction({ kind: 'direct', uid: 'u', messageId: 'm' }, '👍'),
  ]) {
    await assert.rejects(operation, (error) => error.code === 'editable-target-unavailable');
  }
});

test('tuitui reacts with the emoji name and cancels with the same key', async () => {
  const client = sdkClient();
  const bot = new TuituiBotClient({ client });
  const target = { kind: 'group', groupId: 'g', messageId: 'm' };
  assert.equal(await bot.addReaction(target, '👀'), '👀');
  await bot.removeReaction(target, '👀');
  assert.deepEqual(client.calls.reactions, [
    { to: { groupId: 'g' }, messageId: 'm', emoji: '👀' },
    { to: { groupId: 'g' }, messageId: 'm', emoji: '👀', cancel: true },
  ]);
});

// ---------------------------------------------------------------------------
// TuituiRuntime
// ---------------------------------------------------------------------------

test('tuitui runtime connects, answers a direct message and disconnects cleanly', async () => {
  const { runtime, client, asks } = runtimeFixture({ answers: ['你好，我是助手'] });
  try {
    const status = await runtime.start();
    assert.equal(status.ready, true);
    assert.equal(status.connectionState, 'connected');
    assert.equal(status.harnessReachable, true);

    client.subscription.options.onEvent({
      event: 'single_chat',
      uid: 'user-1',
      data: { msgid: 'msg-1', text: 'help me' },
    });
    await eventually(() => client.sent.length > 0, 'the direct reply was sent');
    assert.deepEqual(asks, ['help me']);
    assert.equal(client.sent[0].text, '你好，我是助手');
    assert.deepEqual(client.sent[0].to, { uid: 'user-1' });
  } finally {
    const stopped = await runtime.stop();
    assert.equal(stopped.ready, false);
    assert.equal(stopped.connectionState, 'idle');
    assert.equal(client.subscription.unsubscribed, true);
  }
});

test('tuitui runtime silently rejects an unmentioned group message', async () => {
  const { runtime, client, asks } = runtimeFixture();
  try {
    await runtime.start();
    client.subscription.options.onEvent(chatEvent({
      data: { msgid: 'msg-2', text: '旁听', at_me: false },
    }));
    await eventually(() => runtime.status.messagesRejected === 1, 'the message was counted as rejected');
    assert.deepEqual(asks, []);
    assert.deepEqual(client.sent, []);
  } finally {
    await runtime.stop();
  }
});

test('a freshly bound tuitui bot answers nobody until the allowlist names them', async () => {
  const { runtime, client, asks } = runtimeFixture({
    runtime: { accessPolicy: createAccessPolicy() },
  });
  try {
    await runtime.start();
    client.subscription.options.onEvent({
      event: 'single_chat', uid: 'stranger', data: { msgid: 'msg-1', text: 'hi' },
    });
    await eventually(() => runtime.status.messagesRejected === 1, 'the stranger was rejected');
    assert.deepEqual(asks, []);
    assert.deepEqual(client.sent, [], 'a denied sender gets no reply at all');
  } finally {
    await runtime.stop();
  }
});

test('tuitui runtime reports only when the bot opted in', async () => {
  for (const enabled of [false, true]) {
    const reports = [];
    const client = sdkClient();
    client.agent.report.message_received = (body) => reports.push(body);
    const { runtime } = runtimeFixture({
      client,
      config: enabled ? { agentReport: true } : {},
    });
    try {
      await runtime.start();
      client.subscription.options.onEvent({
        event: 'single_chat', uid: 'user-1', data: { msgid: `m-${enabled}`, text: 'hi' },
      });
      await eventually(() => client.sent.length > 0, 'the reply was sent');
      assert.equal(reports.length, enabled ? 1 : 0);
    } finally {
      await runtime.stop();
    }
  }
});

test('tuitui runtime fails when the credential does not match the saved bot', async () => {
  const { runtime } = runtimeFixture({ config: { platformId: 'other-app' } });
  await assert.rejects(() => runtime.start(), /does not match the saved bot/);
  assert.equal(runtime.status.ready, false);
  assert.equal(runtime.status.error.code, 'tuitui-operation-failed');
  assert.equal(runtime.status.error.details.operation, 'connection.restore');
  assert.equal(typeof runtime.status.lastError, 'string');
});

test('tuitui runtime credentials errors carry a stable code', async () => {
  const { runtime } = runtimeFixture({ token: 'no-separator' });
  await assert.rejects(() => runtime.start(), (error) => error.code === 'invalid-credential');
});

test('tuitui runtime rejects proactive routes that do not match the target kind', async () => {
  const { runtime } = runtimeFixture();
  try {
    await runtime.start();
    const bad = [
      { kind: 'user', route: { targetType: 'group', target: 'g' } },
      { kind: 'user', route: { targetType: 'user', target: '  ' } },
      { kind: 'user', route: { targetType: 'user', target: 'u', extra: 1 } },
      { kind: 'channel', route: { targetType: 'user', target: 'u' } },
      { kind: 'group', route: { targetType: 'group' } },
    ];
    for (const target of bad) {
      await assert.rejects(
        () => runtime.sendProactiveText(target, 'hi'),
        (error) => error.code === 'invalid-target',
        JSON.stringify(target),
      );
    }
  } finally {
    await runtime.stop();
  }
});

test('tuitui runtime maps a proactive route onto the adapter target', async () => {
  const { runtime, client } = runtimeFixture();
  try {
    await runtime.start();
    await runtime.sendProactiveText(
      { kind: 'user', route: { targetType: 'user', target: 'user-9' } },
      '主动消息',
    );
    assert.deepEqual(client.sent.at(-1), { to: { uid: 'user-9' }, text: '主动消息' });

    await runtime.sendProactiveText(
      { kind: 'group', route: { targetType: 'group', target: 'group-9' } },
      '群消息',
      { format: 'markdown' },
    );
    assert.deepEqual(client.sent.at(-1), { to: { groupId: 'group-9' }, text: '群消息' });
  } finally {
    await runtime.stop();
  }
});

test('tuitui runtime refuses proactive work and connection tests before it is ready', async () => {
  const { runtime } = runtimeFixture();
  await assert.rejects(
    () => runtime.sendProactiveText({ kind: 'user', route: { targetType: 'user', target: 'u' } }, 'x'),
    (error) => error.code === 'bot-not-connected',
  );
  await assert.rejects(
    () => runtime.sendConnectionTest('ping'),
    (error) => error.code === 'test-target-unavailable',
  );
});

test('tuitui runtime remembers a direct chat for the connection test', async () => {
  const { runtime, client } = runtimeFixture();
  try {
    await runtime.start();
    client.subscription.options.onEvent({
      event: 'single_chat', uid: 'user-1', data: { msgid: 'msg-1', text: 'hi' },
    });
    await eventually(() => runtime.status.messagesReplied === 1, 'the reply was sent');
    const result = await runtime.sendConnectionTest('连接测试');
    assert.equal(result.sent, true);
    // The remembered target quotes the chat the connection test answers.
    assert.deepEqual(client.sent.at(-1), {
      to: { uid: 'user-1' }, text: '连接测试', referenceMessageId: 'msg-1',
    });
  } finally {
    await runtime.stop();
  }
});

test('tuitui runtime never offers a group session-sync approval', async () => {
  const { runtime } = runtimeFixture();
  try {
    await runtime.start();
    const presented = await runtime.presentSessionSyncApproval(
      { kind: 'group', route: { targetType: 'group', target: 'group-9' } },
      { kind: 'question', interactionId: 'i', sessionId: 's', payload: {}, respond: async () => ({}) },
    );
    assert.equal(presented, false);
  } finally {
    await runtime.stop();
  }
});

test('tuitui runtime times out when the socket never becomes ready', async () => {
  const client = sdkClient({ connected: false });
  const { runtime } = runtimeFixture({
    client,
    runtime: { connectTimeoutMs: 20 },
  });
  await assert.rejects(() => runtime.start(), (error) => error.code === 'ETIMEDOUT');
  assert.equal(runtime.status.connectionState, 'failed');
  await runtime.stop();
});

test('tuitui runtime requires the client and subscription factories', () => {
  assert.throws(
    () => new TuituiRuntime({
      config: { botId: 'b' }, token: 'app-1:secret', harness: {}, state: {},
      createClient: 'nope',
    }),
    TypeError,
  );
  assert.throws(
    () => new TuituiRuntime({ config: { botId: 'b' }, token: 'app-1:secret' }),
    TypeError,
  );
});
