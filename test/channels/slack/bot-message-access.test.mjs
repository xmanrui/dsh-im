import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_SLACK_BOT_MESSAGE_ACCESS,
  allowsSlackBotMessage,
  normalizeSlackBotMessageAccess,
  safeNormalizeSlackBotMessageAccess,
} from '../../../src/channels/slack/bot-message-access.mjs';

test('Slack bot-message access defaults to filtering everything', () => {
  assert.deepEqual(normalizeSlackBotMessageAccess(undefined), EMPTY_SLACK_BOT_MESSAGE_ACCESS);
  assert.deepEqual(normalizeSlackBotMessageAccess(null), EMPTY_SLACK_BOT_MESSAGE_ACCESS);
  assert.equal(allowsSlackBotMessage(EMPTY_SLACK_BOT_MESSAGE_ACCESS, {
    channelId: 'C0123456789',
    botId: 'B0123456789',
  }), false);
});

test('Slack bot-message access requires both the channel and the sender', () => {
  const access = normalizeSlackBotMessageAccess({
    channels: ['C0123456789', ' C0123456789 '],
    senders: ['B0123456789', 'A0123456789', 'B0123456789'],
  });
  assert.deepEqual(access, {
    channels: ['C0123456789'],
    senders: ['B0123456789', 'A0123456789'],
  });
  assert.equal(allowsSlackBotMessage(access, {
    channelId: 'C0123456789', botId: 'B0123456789',
  }), true);
  assert.equal(allowsSlackBotMessage(access, {
    channelId: 'C0123456789', appId: 'A0123456789',
  }), true);
  assert.equal(allowsSlackBotMessage(access, {
    channelId: 'C0123456789', userId: 'U0123456789',
  }), false);
  assert.equal(allowsSlackBotMessage(access, {
    channelId: 'C9999999999', botId: 'B0123456789',
  }), false);
  assert.equal(allowsSlackBotMessage(access, {
    channelId: 'C0123456789', botId: 'B9999999999',
  }), false);
});

test('Slack bot-message access rejects malformed or oversized lists', () => {
  for (const value of [
    [],
    {},
    { channels: ['C0123456789'] },
    { channels: 'C0123456789', senders: [] },
    { channels: ['bad id!'], senders: [] },
    { channels: [], senders: [''] },
    { channels: Array.from({ length: 101 }, (_, index) => `C${index}`), senders: [] },
  ]) {
    assert.throws(() => normalizeSlackBotMessageAccess(value), /机器人消息|频道白名单|机器人白名单/u);
  }
  assert.deepEqual(safeNormalizeSlackBotMessageAccess({ channels: 'broken' }),
    EMPTY_SLACK_BOT_MESSAGE_ACCESS);
});
