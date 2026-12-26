import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TelegramStateStore } from '../../../src/channels/telegram/state-store.mjs';

import {
  createTextBridgeStatus,
  TextHarnessBridge,
} from '../../../src/channels/shared/text-harness-bridge.mjs';
import {
  recoverAssistantTextByPromptRpcId,
} from '../../../src/channels/shared/session-reply-recovery.mjs';

const PROMPT_ID = 'im-check-test-1';

function stateFixture() {
  const sessions = new Map([['direct:chat-a', 'session-check']]);
  const seen = new Set();
  let issued = true;
  return {
    rememberCheckFrame: async () => { issued = true; },
    hasCheckFrame: (frame) => issued && frame.senderId === 'actor-a' && frame.key === 'direct:chat-a'
      && frame.messageId === '4242' && frame.promptRpcId === PROMPT_ID,
    forgetCheckFrame: async () => { issued = false; },
    sessionFor: (key) => sessions.get(key) ?? null,
    setSession: async (key, value) => {
      sessions.set(key, value);
      return true;
    },
    clearSession: async (key) => { sessions.delete(key); },
    hasSeen: (id) => seen.has(id),
    markSeen: async (id) => { seen.add(id); },
    unmarkSeen: async (id) => { seen.delete(id); },
  };
}

function message(messageId, content) {
  return {
    messageId,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    content,
    addressed: true,
    replyTarget: { id: `target-${messageId}`, chatId: 7 },
  };
}

function historyEvents({ ended = true, withAnswer = true, reason = 'completed' } = {}) {
  const events = [
    {
      seq: 1,
      time: 1_000,
      type: 'user/message',
      data: { turn: 3, source: { kind: 'user', rpcId: PROMPT_ID }, content: [{ type: 'text', text: '执行' }] },
    },
    { seq: 2, time: 1_100, type: 'turn/start', data: { turn: 3 } },
  ];
  if (withAnswer) {
    events.push({
      seq: 3,
      time: 1_200,
      type: 'assistant/message',
      data: { turn: 3, message: { content: [{ type: 'text', text: 'готовый ответ хода' }] } },
    });
  }
  if (ended) {
    events.push({ seq: 4, time: 1_300, type: 'turn/end', data: { turn: 3, reason: { kind: reason } } });
  }
  return events;
}

function cadenceBridge({
  state = stateFixture(),
  accessPolicy,
  thinkingCheckButton = true,
  ended = true,
  withAnswer = true,
  reason = 'completed',
} = {}) {
  const opened = [];
  const replaced = [];
  const acks = [];
  const texts = [];
  const deliveries = [];
  const events = historyEvents({ ended, withAnswer, reason });
  let promptId = null;
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram' },
    state,
    accessPolicy,
    status: createTextBridgeStatus(),
    thinkingTraces: true,
    thinkingCheckButton,
    bot: {
      sendText: async (_target, text) => {
        texts.push(text);
        return { providerMessageIds: ['500'] };
      },
      sendDelivery: async (_target, block) => {
        deliveries.push(block);
        return { providerMessageIds: ['501'], deliveryOutcome: 'sent' };
      },
      openThinkingStream: async (_target, options) => {
        opened.push(options);
        return {
          presentation: 'telegram-thinking',
          keepalive: true,
          messageId: 4242,
          providerMessageIds: [],
          update: async () => {},
          sendThinking: async () => {},
          sendToolTrace: async () => {},
          finish: async () => ({ providerMessageIds: ['700'], deliveryOutcome: 'sent' }),
          cancel: () => {},
        };
      },
      sendInteractionCard: async () => ({ providerMessageIds: ['4242'] }),
      replaceMessage: async (target, messageId, block) => {
        replaced.push({ target, messageId, block });
        return { providerMessageIds: [String(messageId)] };
      },
      answerInteractionCallback: async (callbackQueryId, notice) => {
        acks.push({ callbackQueryId, notice });
      },
    },
    harness: {
      sessionExists: async () => false,
      createSession: async () => 'session-check',
      newPromptRpcId: () => PROMPT_ID,
      workspaceSession: () => ({
        sessionExists: async () => true,
        readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
        ask: async (_prompt, options = {}) => {
          promptId = options.promptRpcId ?? null;
          return 'ответ модели';
        },
      }),
      ask: async () => 'ответ модели',
    },
    logger: { warn() {}, error() {} },
  });
  return { bridge, opened, replaced, acks, texts, deliveries, promptId: () => promptId };
}

function press(data, { providerMessageId = 4242 } = {}) {
  return {
    messageId: 'update-1',
    callbackQueryId: 'query-1',
    providerMessageId,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    addressed: true,
    data,
    replyTarget: { chatId: 7 },
  };
}

test('with the option on, every cadence frame carries the Check button and the prompt id', async () => {
  const { bridge, opened, promptId } = cadenceBridge();

  await bridge.accept(message('check-one', '执行'));

  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].traceMarkup.inline_keyboard, [[{
    text: '检查',
    callback_data: `cad|${PROMPT_ID}`,
  }]]);
  assert.equal(promptId(), PROMPT_ID, 'the prompt is submitted under the button id');
});

test('with the option off (default), no cadence keyboard and no forced prompt id', async () => {
  const { bridge, opened, promptId } = cadenceBridge({ thinkingCheckButton: false });

  await bridge.accept(message('check-two', '执行'));

  assert.deepEqual(opened, [undefined]);
  assert.equal(promptId(), null);
});

test('a Check press while the turn is still running does nothing', async () => {
  const { bridge, replaced, acks, texts, deliveries } = cadenceBridge({ ended: false });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, [], 'the frame must stay untouched');
  assert.deepEqual(texts, [], 'no extra message is sent');
  assert.deepEqual(deliveries, []);
  assert.deepEqual(acks, [{ callbackQueryId: 'query-1', notice: undefined }]);
});

test('a Check press after the turn ended replaces the frame with the last model message', async () => {
  const { bridge, replaced, acks, texts, deliveries } = cadenceBridge();

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, [{
    target: { chatId: 7 },
    messageId: '4242',
    block: { kind: 'text', text: 'готовый ответ хода', format: 'markdown' },
  }]);
  assert.deepEqual(texts, [], 'the answer is placed in the frame, not sent as a new message');
  assert.deepEqual(deliveries, []);
  assert.deepEqual(acks, [{ callbackQueryId: 'query-1', notice: undefined }]);
});

test('a Check press for a turn without an answer leaves the frame untouched', async () => {
  const { bridge, replaced, texts } = cadenceBridge({ withAnswer: false });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, []);
  assert.deepEqual(texts, []);
});

test('a Check press for a cancelled turn leaves the frame untouched', async () => {
  const { bridge, replaced } = cadenceBridge({ reason: 'cancelled' });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, []);
});

test('recoverAssistantTextByPromptRpcId returns pending, ready and missing states', async () => {
  const sessionOf = (events) => ({
    readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
  });
  assert.equal((await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents({ ended: false })),
    promptRpcId: PROMPT_ID,
  })).status, 'pending');
  const ready = await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents()),
    promptRpcId: PROMPT_ID,
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.text, 'готовый ответ хода');
  assert.equal((await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents({ withAnswer: false })),
    promptRpcId: PROMPT_ID,
  })).status, 'missing');
});

test('recovery reads the turn that owns the prompt, not the next turn', async () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 6 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: PROMPT_ID } } },
    {
      seq: 3,
      type: 'assistant/message',
      data: { turn: 6, message: { content: [{ type: 'text', text: 'ответ шестого хода' }] } },
    },
    { seq: 4, type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } },
    { seq: 5, type: 'turn/start', data: { turn: 7 } },
    { seq: 6, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im-next' } } },
    {
      seq: 7,
      type: 'assistant/message',
      data: { turn: 7, message: { content: [{ type: 'text', text: 'ответ седьмого хода' }] } },
    },
    { seq: 8, type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } },
  ];
  const session = {
    readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
  };
  const state = await recoverAssistantTextByPromptRpcId({ session, promptRpcId: PROMPT_ID });
  assert.equal(state.status, 'ready');
  assert.equal(state.turn, 6);
  assert.equal(state.text, 'ответ шестого хода');
});

test('a prompt whose turn/start is on an older page still finds its own turn', async () => {
  const pages = [
    [
      { seq: 6, type: 'turn/start', data: { turn: 7 } },
      { seq: 7, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im-next' } } },
      {
        seq: 8,
        type: 'assistant/message',
        data: { turn: 7, message: { content: [{ type: 'text', text: 'ответ седьмого хода' }] } },
      },
      { seq: 9, type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } },
    ],
    [
      { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: PROMPT_ID } } },
      {
        seq: 3,
        type: 'assistant/message',
        data: { turn: 6, message: { content: [{ type: 'text', text: 'ответ шестого хода' }] } },
      },
      { seq: 4, type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } },
    ],
    [{ seq: 1, type: 'turn/start', data: { turn: 6 } }],
  ];
  let calls = 0;
  const session = {
    readHistory: async () => {
      const events = pages[Math.min(calls, pages.length - 1)];
      calls += 1;
      return { events: events.map((event) => ({ event })), hasMore: calls < pages.length };
    },
  };
  const state = await recoverAssistantTextByPromptRpcId({ session, promptRpcId: PROMPT_ID });
  assert.equal(state.status, 'ready');
  assert.equal(state.turn, 6);
  assert.equal(state.text, 'ответ шестого хода');
  assert.equal(calls, 3, 'the missing turn/start pulls one more page');
});

test('with thinking traces off, the progress placeholder still carries the Check button', async () => {
  const opened = [];
  const promptIds = [];
  const events = historyEvents();
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram' },
    state: stateFixture(),
    status: createTextBridgeStatus(),
    thinkingTraces: false,
    thinkingCheckButton: true,
    bot: {
      sendText: async () => ({ providerMessageIds: ['500'] }),
      openDeliveryStream: async (_target, options) => {
        opened.push(options);
        return {
          presentation: 'telegram-delivery',
          keepalive: true,
          providerMessageIds: ['4242'],
          update: async () => {},
          finish: async () => ({ providerMessageIds: ['700'], deliveryOutcome: 'sent' }),
          cancel: () => {},
          fail: async () => ({ providerMessageIds: [], deliveryOutcome: 'failed' }),
        };
      },
      sendInteractionCard: async () => ({ providerMessageIds: ['4242'] }),
      answerInteractionCallback: async () => {},
    },
    harness: {
      sessionExists: async () => false,
      createSession: async () => 'session-check',
      newPromptRpcId: () => PROMPT_ID,
      workspaceSession: () => ({
        sessionExists: async () => true,
        readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
        ask: async (_prompt, options = {}) => {
          promptIds.push(options.promptRpcId);
          return 'ответ модели';
        },
      }),
      ask: async () => 'ответ модели',
    },
    logger: { warn() {}, error() {} },
  });

  await bridge.accept(message('check-placeholder', '执行'));

  assert.deepEqual(opened[0].traceMarkup.inline_keyboard, [[{
    text: '检查',
    callback_data: `cad|${PROMPT_ID}`,
  }]]);
  assert.equal(promptIds.at(-1), PROMPT_ID, 'the placeholder turn keeps its prompt id');
});

test('Check survives restart only for the original sender and frame, and is consumed once', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const state = await new TelegramStateStore(path).load();
  const first = cadenceBridge({ state });
  await first.bridge.accept(message('original', 'sample'));
  await first.opened[0].onTraceSent('4242');
  const data = first.opened[0].traceMarkup.inline_keyboard[0][0].callback_data;
  const reloaded = await new TelegramStateStore(path).load();
  const disabled = cadenceBridge({ state: reloaded, thinkingCheckButton: false });
  await disabled.bridge.acceptCallback(press(data));
  assert.deepEqual(disabled.replaced, []);

  let allowed = false;
  const accessPolicy = { isPrivileged: () => allowed, getSettings: () => null };
  const { bridge, replaced } = cadenceBridge({ state: reloaded, accessPolicy });
  await bridge.acceptCallback(press(data));
  allowed = true;
  for (const change of [
    { senderId: 'actor-b' }, { conversationId: 'elsewhere' }, { kind: 'group' },
    { providerMessageId: 222 }, { addressed: false }, { data: 'cad|other' },
  ]) await bridge.acceptCallback({ ...press(data), ...change });
  assert.deepEqual(replaced, []);
  await Promise.all([bridge.acceptCallback(press(data)), bridge.acceptCallback(press(data))]);
  assert.equal(replaced.length, 1);
  const again = cadenceBridge({ state: await new TelegramStateStore(path).load() });
  await again.bridge.acceptCallback(press(data));
  assert.deepEqual(again.replaced, []);
});

test('a truncated page cannot associate a prompt with the following turn', async () => {
  const events = historyEvents();
  events.splice(1, 1);
  events.push(...historyEvents().slice(1).map((event) => ({
    ...event, seq: event.seq + 4, data: { ...event.data, turn: 4 },
  })));
  for (const hasMore of [true, false]) {
    const session = { readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore }) };
    const result = await recoverAssistantTextByPromptRpcId({ session, promptRpcId: PROMPT_ID, maxPages: 1 });
    assert.equal(result.status, 'missing');
  }
});

test('Check uses the outgoing tool markup guard', async (t) => {
  if (process.env.DSH_IM_OUTGOING_TOOL_CALL_GUARD === '0') return t.skip('guard disabled');
  const events = historyEvents();
  events[2].data.message.content[0].text = '<tool_call>hidden</tool_call>';
  const session = { readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }) };
  const result = await recoverAssistantTextByPromptRpcId({ session, promptRpcId: PROMPT_ID });
  assert.equal(result.status, 'ready');
  assert.doesNotMatch(result.text, /hidden|tool_call/);
});
