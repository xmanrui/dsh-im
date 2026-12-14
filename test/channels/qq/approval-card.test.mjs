import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createQqApprovalCard,
  parseQqApprovalReply,
  qqApprovalCardText,
  qqApprovalKeyboard,
  QQ_APPROVAL_CARD_MAX_CHARS,
} from '../../../src/channels/qq/approval-card.mjs';
import { HarnessApprovalQueue } from '../../../src/channels/shared/harness-approval.mjs';

function approval(overrides = {}) {
  return {
    interaction: {
      payload: {
        type: 'approval/requested',
        sessionId: 'session-1',
        approvalId: 'approval-1',
        toolName: 'plugin_manager',
        reason: 'escalate sandbox to danger-full-access: plugin_manager {"action":"list_plugins","limit":100}.',
        ...overrides.payload,
      },
    },
    toolCall: {
      name: 'plugin_manager',
      arguments: { action: 'list_plugins', limit: 100 },
      ...overrides.toolCall,
    },
    text: 'plain text approval',
    interactiveCard: false,
  };
}

function fakeBot({ failCard = false } = {}) {
  const sent = [];
  return {
    sent,
    send: async (payload) => {
      if (failCard) throw new Error('markdown not allowed');
      sent.push({ kind: 'card', payload });
    },
    sendText: async (target, text) => { sent.push({ kind: 'text', target, text }); },
  };
}

test('the keyboard binds both decisions to the same opaque presentation token', () => {
  const token = 'abcdef0123456789abcdef01';
  const { content } = qqApprovalKeyboard(token);
  const buttons = content.rows.flatMap((row) => row.buttons);
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((button) => button.action.data), [
    `/approval ${token} 同意`, `/approval ${token} 拒绝`,
  ]);
  for (const button of buttons) {
    assert.equal(button.action.type, 2, 'a command button sends its data as a typed message');
    assert.equal(button.action.enter, true);
    assert.equal(button.action.permission.type, 2);
    assert.ok(button.render_data.label);
  }
});

test('the card body names the tool, its arguments and the reason', () => {
  const text = qqApprovalCardText(approval());
  assert.match(text, /调用工具：plugin_manager/);
  assert.match(text, /调用参数：{"action":"list_plugins","limit":100}/);
  assert.match(text, /调用原因：escalate sandbox to danger-full-access/);
});

test('the card body never repeats the type-a-decision prompt', () => {
  const text = qqApprovalCardText(approval());
  assert.ok(!text.includes('请精准回复'), 'buttons carry the decision, so the prompt must go');
});

test('an approval without a tool call keeps just the tool and the reason', () => {
  const bare = approval({ toolCall: { name: 'plugin_manager', arguments: undefined } });
  const text = qqApprovalCardText(bare);
  assert.match(text, /调用工具：plugin_manager/);
  assert.ok(!text.includes('调用参数：'));
  assert.match(text, /调用原因：/);
});

test('render sends markdown with the keyboard and claims the decision guidance', async () => {
  const bot = fakeBot();
  const card = createQqApprovalCard({ bot, target: { id: 'u1' }, logger: { warn() {} } });
  const pending = approval();
  await card.render(pending);
  assert.equal(bot.sent.length, 1);
  const { payload } = bot.sent[0];
  assert.equal(payload.msgType, 2);
  assert.ok(payload.markdown.content.includes('调用工具：plugin\\_manager'), 'the body is markdown-escaped');
  assert.match(pending.cardToken, /^[a-f0-9]{24}$/u);
  assert.deepEqual(payload.keyboard, qqApprovalKeyboard(pending.cardToken));
  assert.ok(!JSON.stringify(payload).includes(pending.interaction.payload.approvalId));
  assert.equal(pending.interactiveCard, true);
});

test('a refused markdown send falls back to the plain-text approval', async () => {
  const bot = fakeBot({ failCard: true });
  const card = createQqApprovalCard({ bot, target: { id: 'u1' }, logger: { warn() {} } });
  const pending = approval();
  await card.render(pending);
  assert.deepEqual(bot.sent.map((entry) => entry.kind), ['text']);
  assert.equal(bot.sent[0].text, 'plain text approval');
  assert.equal(pending.interactiveCard, false, 'the plain-text path keeps the queue prompts');
  assert.equal(pending.cardToken, undefined);
});

test('long arguments are visible in full or the entire approval falls back to plain text', async () => {
  const bot = fakeBot();
  const card = createQqApprovalCard({ bot, target: { id: 'u1' }, logger: { warn() {} } });
  const withArgs = (size) => approval({
    toolCall: { arguments: { notes: 'x'.repeat(size), target: 'important-last-field' } },
  });
  await card.render(withArgs(500));
  assert.match(bot.sent[0].payload.markdown.content, /important-last-field/);
  const large = withArgs(QQ_APPROVAL_CARD_MAX_CHARS);
  large.text = JSON.stringify(large.toolCall.arguments);
  await card.render(large);
  assert.equal(bot.sent[1].kind, 'text');
  assert.equal(bot.sent[1].text, large.text);
  assert.equal(large.cardToken, undefined);
  assert.equal(large.interactiveCard, false);
});

test('non-JSON tool arguments retain significant line breaks', () => {
  const raw = 'first line\n  second line';
  assert.ok(qqApprovalCardText(approval({ toolCall: { arguments: raw } })).includes(raw));
});

test('an oversized body falls back to the plain-text approval', async () => {
  const bot = fakeBot();
  const card = createQqApprovalCard({ bot, target: { id: 'u1' }, logger: { warn() {} } });
  const pending = approval({ payload: { reason: 'x'.repeat(QQ_APPROVAL_CARD_MAX_CHARS) } });
  await card.render(pending);
  assert.deepEqual(bot.sent.map((entry) => entry.kind), ['text']);
  assert.equal(pending.interactiveCard, false);
});

test('a bot without a keyboard send yields no render context', () => {
  assert.deepEqual(createQqApprovalCard({ bot: {}, target: { id: 'u1' } }), {});
});

test('a QQ approval press survives a transient failure but never answers a question or a new route', async () => {
  const bot = fakeBot();
  const queue = new HarnessApprovalQueue({ logger: { error() {} } });
  const route = { key: 'c2c:u1', actor: 'u1', send: async (text) => bot.sendText('u1', text) };
  const attempts = [];
  const pending = approval({ payload: { callId: 'call-1' }, toolCall: { callId: 'call-1' } });
  await queue.handleRequested({
    kind: 'approval', sessionId: 'session-1', rpcId: 'rpc-1',
    payload: pending.interaction.payload, toolCall: pending.toolCall,
    respond: async ({ value }) => {
      attempts.push(value);
      if (attempts.length === 1) throw new Error('temporary failure');
    },
  }, { ...route, ...createQqApprovalCard({ bot, target: 'u1' }) });
  const data = bot.sent[0].payload.keyboard.content.rows[0].buttons[0].action.data;
  const press = { ...route, ...parseQqApprovalReply(data) };
  await queue.claimReply({ ...press, hasPendingQuestion: true }).process();
  assert.match(bot.sent.at(-1).text, /请先完成当前问题/);
  assert.equal(attempts.length, 0);
  await queue.claimReply(press).process();
  assert.equal(queue.hasPending(route.key), true);
  await queue.claimReply(press).process();
  assert.deepEqual(attempts[1], { sessionId: 'session-1', approvalId: 'approval-1', outcome: 'allowed-once' });
  assert.equal(queue.hasPending(route.key), false);
  const restarted = new HarnessApprovalQueue();
  await restarted.claimReply(press).process();
  assert.match(bot.sent.at(-1).text, /已处理/);
  assert.equal(attempts.length, 2);
});
