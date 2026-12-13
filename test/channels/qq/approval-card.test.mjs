import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createQqApprovalCard,
  qqApprovalCardText,
  qqApprovalKeyboard,
  QQ_APPROVAL_CARD_MAX_CHARS,
} from '../../../src/channels/qq/approval-card.mjs';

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

test('the keyboard sends the two decision words the shared queue already reads', () => {
  const { content } = qqApprovalKeyboard();
  const buttons = content.rows.flatMap((row) => row.buttons);
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((button) => button.action.data), ['同意', '拒绝']);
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
  assert.match(text, /调用参数：{ "action": "list_plugins", "limit": 100 }/);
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
  assert.deepEqual(payload.keyboard, qqApprovalKeyboard());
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
