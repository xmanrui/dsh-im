import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeDeliveryTarget, supportsDeliveryChannel } from '../../../plugin-src/host/delivery-adapter.mjs';
import {
  conversationKeyMatchesTarget,
  deliverySuggestionFromConversationKey,
  privateDeliverySuggestionFromConversationKey,
  resolveConversationKey,
  resolvePrivateConversationKey,
} from '../../../plugin-src/host/delivery-suggestions.mjs';

function target(kind, route, extra = {}) {
  return normalizeDeliveryTarget('tuitui', { targetId: 'daily', name: 'Daily', kind, route, ...extra });
}

test('tuitui is an allowlisted proactive-delivery channel', () => {
  assert.equal(supportsDeliveryChannel('tuitui'), true);
});

test('tuitui routes keep botId outside and derive targetType from kind', () => {
  assert.deepEqual(target('user', { target: 'u_123' }), {
    targetId: 'daily',
    name: 'Daily',
    kind: 'user',
    route: { targetType: 'user', target: 'u_123' },
  });
  assert.deepEqual(target('group', { target: 'g_9' }).route, { targetType: 'group', target: 'g_9' });
});

test('tuitui accepts an explicit targetType only when it matches the kind', () => {
  assert.deepEqual(target('group', { targetType: 'group', target: 'g_9' }).route, {
    targetType: 'group',
    target: 'g_9',
  });
  assert.throws(
    () => target('user', { targetType: 'group', target: 'g_9' }),
    (error) => error.code === 'invalid-target' && /targetType must match/.test(error.message),
  );
});

test('tuitui rejects unknown fields, unsupported kinds and blank targets', () => {
  assert.throws(
    () => target('user', { target: 'u_1', botId: 'bot' }),
    (error) => error.code === 'invalid-target' && /unknown field/.test(error.message),
  );
  assert.throws(
    () => normalizeDeliveryTarget('tuitui', { targetId: 't', kind: 'chat', route: { target: 'x' } }),
    (error) => error.code === 'invalid-target' && /kind is not supported/.test(error.message),
  );
  assert.throws(
    () => target('user', { target: '  u_1  ' }),
    (error) => error.code === 'invalid-target',
  );
  assert.throws(
    () => target('user', {}),
    (error) => error.code === 'invalid-target',
  );
});

test('tuitui suggestions split private keys from group keys', () => {
  // The bridge builds `${kind}:${conversationId}`, so private chats are `direct:<uid>`.
  assert.deepEqual(deliverySuggestionFromConversationKey('tuitui', 'direct:u_123'), {
    kind: 'user',
    route: { targetType: 'user', target: 'u_123' },
  });
  // `p2p:<uid>` stays accepted for older state files.
  assert.deepEqual(deliverySuggestionFromConversationKey('tuitui', 'p2p:u_123'), {
    kind: 'user',
    route: { targetType: 'user', target: 'u_123' },
  });
  // The sender segment is dropped: the delivery route addresses the group only.
  assert.deepEqual(deliverySuggestionFromConversationKey('tuitui', 'group:g_9:u_123'), {
    kind: 'group',
    route: { targetType: 'group', target: 'g_9' },
  });
  assert.deepEqual(deliverySuggestionFromConversationKey('tuitui', 'group:g_9'), {
    kind: 'group',
    route: { targetType: 'group', target: 'g_9' },
  });
  assert.equal(deliverySuggestionFromConversationKey('tuitui', 'group:g:u1:u2'), null);
  assert.equal(deliverySuggestionFromConversationKey('tuitui', 'group:g:'), null);
  assert.equal(deliverySuggestionFromConversationKey('tuitui', 'direct:'), null);
  assert.equal(deliverySuggestionFromConversationKey('tuitui', 'direct:u 1'), null);
});

test('tuitui private suggestions follow direct: and reject groups and legacy p2p', () => {
  assert.deepEqual(privateDeliverySuggestionFromConversationKey('tuitui', 'direct:u_1'), {
    kind: 'user',
    route: { targetType: 'user', target: 'u_1' },
  });
  assert.equal(privateDeliverySuggestionFromConversationKey('tuitui', 'group:g:u'), null);
  // A legacy key still yields a user route, but it no longer counts as the
  // current private binding, so Session sync will not attach to it.
  assert.deepEqual(deliverySuggestionFromConversationKey('tuitui', 'p2p:u_1'), {
    kind: 'user',
    route: { targetType: 'user', target: 'u_1' },
  });
  assert.equal(privateDeliverySuggestionFromConversationKey('tuitui', 'p2p:u_1'), null);
});

test('tuitui group deliveries resolve back to the persisted group:group:user key', () => {
  const groupTarget = { kind: 'group', route: { targetType: 'group', target: 'g_9' } };
  assert.equal(conversationKeyMatchesTarget('tuitui', 'group:g_9:u_1', groupTarget), true);
  assert.equal(conversationKeyMatchesTarget('tuitui', 'group:g_9:u_2', groupTarget), true);
  assert.equal(conversationKeyMatchesTarget('tuitui', 'group:g_other:u_1', groupTarget), false);
  assert.equal(resolveConversationKey('tuitui', { 'group:g_9:u_1': 's1' }, groupTarget), 'group:g_9:u_1');
  // Two members of the same group are two conversations for the bot, so the
  // private-sync resolver must stay null while the general one stays usable.
  assert.equal(
    resolvePrivateConversationKey('tuitui', { 'group:g_9:u_1': 's1', 'group:g_9:u_2': 's2' }, groupTarget),
    null,
  );
});
