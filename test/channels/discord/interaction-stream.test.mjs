import assert from 'node:assert/strict';
import test from 'node:test';

import { DiscordHarnessBridge } from '../../../src/channels/discord/discord-bridge.mjs';
import { DiscordBotClient } from '../../../src/channels/discord/discord-runtime.mjs';

const channelId = '222222222222222222';
const actor = '333333333333333333';
const target = { channelId, replyToMessageId: '111111111111111111' };

function inbound(messageId, content) {
  return {
    messageId, content, senderId: actor, senderIsBot: false,
    kind: 'group', conversationId: channelId, addressed: true, requiresMention: false,
    replyTarget: { channelId, replyToMessageId: messageId },
  };
}

async function flushPreview(t) {
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
}

function fixture(t, { answer, interaction, onEdit, onCreate, ask } = {}) {
  const events = [];
  const api = {
    async createMessage(data) {
      await onCreate?.(data);
      const id = 'msg-' + (events.length + 1);
      events.push({ ...data, id, op: 'create' });
      return { id };
    },
    async editMessage(data) {
      await onEdit?.(data);
      events.push({ ...data, id: data.messageId, op: 'edit' });
      return { id: data.messageId };
    },
    async sendTyping() {},
    async createInteractionResponse() {},
  };
  const bot = new DiscordBotClient({ api });
  const presented = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const seen = new Set();
  const bridge = new DiscordHarnessBridge({
    bot,
    logger: { warn() {}, error() {} },
    state: {
      sessionFor: () => 'session-one',
      hasSeen: (id) => seen.has(id),
      async markSeen(id) { seen.add(id); },
      async unmarkSeen(id) { seen.delete(id); },
    },
    signal: controller.signal,
    harness: {
      sessionExists: async () => true,
      async ask(sessionId, _text, options) {
        if (ask) return ask(options);
        await options.onUpdate({ type: 'text', text: '提问前的预览' });
        if (interaction) {
          await options.onInteraction({
            sessionId, interactionId: 'one', rpcId: 'rpc-one',
            ...interaction,
            async respond(result) {
              submitted.resolve(result.value);
              return { accepted: true };
            },
          });
          presented.resolve(options);
          await resume.promise;
        }
        return answer;
      },
    },
  });
  return {
    bot, bridge, events, presented: presented.promise, submitted: submitted.promise,
    resume: () => resume.resolve(),
    start: (replyTarget = target) => bridge.accept({
      ...inbound(target.replyToMessageId, '开始测试'), replyTarget,
    }),
  };
}

const question = {
  kind: 'question',
  payload: {
    type: 'question/requested', sessionId: 'session-one',
    questions: [{ id: 'first', question: '问题一' }, { id: 'second', question: '问题二' }],
  },
};

const approval = {
  kind: 'approval',
  payload: {
    type: 'approval/requested', sessionId: 'session-one', approvalId: 'one',
    toolName: 'read', callId: 'call-one',
  },
  toolCall: { callId: 'call-one', name: 'read', arguments: '{"path":"test.txt"}' },
};

test('Discord puts every long answer chunk below the last question, with no preview between questions (#682)', { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = '甲'.repeat(1888) + '\n' + '乙'.repeat(1165);
  const fx = fixture(t, { interaction: question, answer });
  const sent = fx.start();
  const options = await fx.presented;
  const old = fx.events[0];
  const afterFirst = fx.events.length;
  await options.onUpdate({ type: 'text', text: '等待第一题' });
  await flushPreview(t);
  assert.equal(fx.events.length, afterFirst);
  await fx.bridge.accept(inbound('answer-1', '第一个答案'));
  assert.match(fx.events.at(-1).content, /问题二/);
  await options.onUpdate({ type: 'text', text: '仍在等待作答' });
  await flushPreview(t);
  assert.equal(fx.events.length, afterFirst + 1);
  await fx.bridge.accept(inbound('answer-2', '第二个答案'));
  assert.deepEqual((await fx.submitted).answer.answers.map((entry) => entry.custom), ['第一个答案', '第二个答案']);
  fx.resume();
  const receipt = await sent;
  assert.deepEqual(fx.events.slice(afterFirst + 1).map((x) => x.op), ['create', 'create']);
  const chunks = fx.events.slice(-2);
  assert.equal(chunks.map((x) => x.content).join('\n'), answer);
  assert.ok(chunks.every((x) => x.channelId === channelId));
  assert.equal(chunks[0].replyToMessageId, target.replyToMessageId);
  assert.equal(chunks[1].replyToMessageId, undefined);
  assert.deepEqual(receipt.providerMessageIds, [old.id, ...chunks.map((x) => x.id)]);
  assert.ok(fx.events.slice(afterFirst).every((x) => x.id !== old.id));
});

test('Discord puts tool progress below a typed approval and edits only that new message (#638)', { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fx = fixture(t, { interaction: approval, answer: '审批后的最终回答' });
  const sent = fx.start();
  const options = await fx.presented;
  const card = fx.events.at(-1);
  await options.onUpdate({ type: 'text', text: '等待审批' });
  await flushPreview(t);
  assert.equal(fx.events.at(-1), card);
  await fx.bridge.accept(inbound('typed', '批准'));
  assert.equal((await fx.submitted).outcome, 'allowed-once');
  assert.equal(fx.events.at(-1).id, card.id);
  await options.onUpdate({ type: 'tool', name: 'read' });
  await flushPreview(t);
  const preview = fx.events.at(-1);
  assert.equal(preview.op, 'create');
  assert.match(preview.content, /read/);
  fx.resume();
  const result = await sent;
  assert.equal(fx.events.at(-1).id, preview.id);
  assert.equal(fx.events.at(-1).content, '审批后的最终回答');
  assert.deepEqual(result.providerMessageIds, [fx.events[0].id, preview.id]);
});

test('a question in a fallback channel does not repeat the original Thread notice', { timeout: 3000 }, async (t) => {
  const fx = fixture(t, { interaction: question, answer: '完成' });
  const sent = fx.start({ ...target, notice: 'Thread 提示' });
  await fx.presented;
  await fx.bridge.accept(inbound('a', '一个'));
  await fx.bridge.accept(inbound('b', '两个'));
  fx.resume();
  await sent;
  assert.ok(fx.events[0].content.startsWith('Thread 提示'));
  assert.ok(fx.events.filter((event) => event.id !== fx.events[0].id)
    .every((event) => !event.content.includes('Thread 提示')));
});

for (const stop of [false, true]) {
  test(`a fast ${stop ? 'stop' : 'Web decision'} cannot overtake a Discord approval still being sent`, { timeout: 3000 }, async (t) => {
    const posting = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    const fx = fixture(t, {
      async ask(options) {
        void options.onInteraction({
          ...approval, sessionId: 'session-one', interactionId: 'one', rpcId: 'rpc-one',
          async respond() { return { accepted: true }; },
        });
        await posting.promise;
        if (stop) throw Object.assign(new Error('stopped'), { code: 'turn-stopped' });
        return '快速回答';
      },
      async onCreate({ components }) {
        if (components) {
          posting.resolve();
          await deliver.promise;
        }
      },
    });
    const sent = fx.start();
    await posting.promise;
    await new Promise(setImmediate);
    deliver.resolve();
    await sent;
    const created = fx.events.filter((event) => event.op === 'create');
    assert.ok(created[1].components?.length);
    assert.equal(created[2].content, stop ? '已停止。' : '快速回答');
  });
}

test('Discord sends a short answer below the approved button card (#638)', { timeout: 3000 }, async (t) => {
  const fx = fixture(t, { interaction: approval, answer: '审批后的最终回答' });
  const sent = fx.start();
  await fx.presented;
  const card = fx.events.at(-1);
  const button = card.components[0].components[0].custom_id;
  await fx.bridge.acceptCallback({
    ...inbound('approval-click', ''), data: button, providerMessageId: card.id,
    callbackQueryId: 'interaction-1|token-1',
  });
  assert.equal((await fx.submitted).outcome, 'allowed-once');
  assert.equal(fx.events.at(-1).id, card.id);
  assert.deepEqual(fx.events.at(-1).components, []);
  fx.resume();
  await sent;
  assert.equal(fx.events.at(-1).content, '审批后的最终回答');
  assert.equal(fx.events.at(-1).op, 'create');
  assert.ok(fx.events.slice(fx.events.indexOf(card)).every((x) => x.id !== fx.events[0].id));
});

test('a rejected Discord continuation does not send an already delivered first chunk twice', { timeout: 3000 }, async (t) => {
  const prefix = '长'.repeat(1900);
  const fx = fixture(t, {
    interaction: question, answer: prefix + '\n末段',
    onCreate({ content }) {
      if (content === '末段') throw Object.assign(new Error('forbidden'), { status: 403 });
    },
  });
  const sent = fx.start();
  await fx.presented;
  await fx.bridge.accept(inbound('answer-1', '第一个答案'));
  await fx.bridge.accept(inbound('answer-2', '第二个答案'));
  fx.resume();
  const result = await sent;
  assert.equal(fx.events.filter((x) => x.content === prefix).length, 1);
  assert.equal(result.deliveryOutcome, 'failed');
  assert.deepEqual(result.providerMessageIds, [fx.events[0].id, fx.events.find((x) => x.content === prefix).id]);
});

test('a timed-out first Discord POST after a question is reported as uncertain without resending', { timeout: 3000 }, async (t) => {
  let attempts = 0;
  const fx = fixture(t, {
    interaction: question, answer: '回复超时',
    onCreate({ content }) {
      if (content !== '回复超时') return;
      attempts++;
      throw new DOMException('Timeout', 'TimeoutError');
    },
  });
  const sent = fx.start();
  await fx.presented;
  await fx.bridge.accept(inbound('a', '一个'));
  await fx.bridge.accept(inbound('b', '两个'));
  fx.resume();
  const result = await sent;
  assert.equal(attempts, 1);
  assert.equal(result.deliveryOutcome, 'unknown');
  assert.deepEqual(result.providerMessageIds, [fx.events[0].id]);
});

test('a later approval retires the post-question preview and keeps the original thread notice only once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fx = fixture(t);
  const stream = await fx.bot.openStream({ ...target, notice: 'Thread 提示' });
  const old = stream.messageId;
  stream.update('待发预览');
  await stream.beforeInteraction();
  assert.equal(fx.events.at(-1).id, old);
  assert.equal(fx.events.at(-1).content, 'Thread 提示\n\n⤵️ 最终结果见下方');
  await stream.beforeInteraction();
  assert.equal(fx.events.length, 2);
  stream.update('题后进度');
  t.mock.timers.tick(800);
  await new Promise(setImmediate);
  const next = stream.messageId;
  assert.notEqual(next, old);
  assert.equal(fx.events.at(-1).op, 'create');
  assert.equal(fx.events.at(-1).content, '题后进度');
  await stream.beforeInteraction();
  assert.equal(fx.events.at(-1).id, next);
  assert.equal(fx.events.at(-1).content, '⤵️ 最终结果见下方');
  await stream.finish('审批后最终回答');
  assert.equal(fx.events.at(-1).op, 'create');
  assert.equal(fx.events.at(-1).content, '审批后最终回答');
  assert.deepEqual(stream.providerMessageIds, [old, next, fx.events.at(-1).id]);
});

test('Discord drains an in-flight edit and drops the queued preview before presenting the interaction', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const editing = Promise.withResolvers();
  const fx = fixture(t, {
    onEdit({ content }) { if (content === '在途') return editing.promise; },
  });
  const stream = await fx.bot.openStream(target);
  stream.update('在途');
  t.mock.timers.tick(800);
  stream.update('丢弃');
  const rotation = stream.beforeInteraction();
  await new Promise(setImmediate);
  assert.equal(fx.events.length, 1);
  editing.resolve();
  await rotation;
  t.mock.timers.tick(1200);
  await stream.finish('完整回答');
  assert.deepEqual(fx.events.map((x) => [x.op, x.content]), [
    ['create', '正在处理…'], ['edit', '在途'], ['edit', '⤵️ 最终结果见下方'], ['create', '完整回答'],
  ]);
});

test('a missing old Discord preview cannot block a new reply or break its Markdown fences', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = fixture(t, { onEdit() { throw new Error('preview deleted'); } });
  const stream = await fx.bot.openStream(target);
  await stream.beforeInteraction();
  await stream.finish('```js\n' + 'const x = 1;\n'.repeat(175) + '```');
  const chunks = fx.events.slice(1);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((x) => x.op === 'create' && x.content.length <= 1900
    && x.content.startsWith('```js') && x.content.endsWith('```')));
  assert.equal(chunks.flatMap((x) => x.content.match(/const x = 1;/g)).length, 175);
});

test('without a Discord interaction the initial message is still edited in place', async (t) => {
  const fx = fixture(t, { answer: '普通回答' });
  const receipt = await fx.start();
  assert.deepEqual(fx.events.map((x) => x.op), ['create', 'edit']);
  assert.equal(fx.events[0].id, fx.events[1].id);
  assert.deepEqual(receipt.providerMessageIds, [fx.events[0].id]);
});
