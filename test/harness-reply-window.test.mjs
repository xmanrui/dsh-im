import assert from 'node:assert/strict';
import test from 'node:test';
import { HarnessClient, HarnessReplyTracker } from '../src/channels/weixin/harness-client.mjs';
import { hasActiveHarnessInteractionOwner } from '../src/channels/shared/harness-client.mjs';

const start = (seq, turn) => ({ type: 'turn/start', seq, data: { turn } });
const input = (seq, rpcId) => ({ type: 'user/message', seq, data: { source: { kind: 'user', rpcId } } });
const answer = (seq, turn, text) => ({
  type: 'assistant/message', seq, data: { turn, message: { content: [{ type: 'text', text }] } },
});
const end = (seq, turn) => ({ type: 'turn/end', seq, data: { turn, reason: 'completed' } });

test('a pre-baseline turn start supplies context only for the exact later prompt', () => {
  const tracker = new HarnessReplyTracker({ promptRpcId: 'mine', afterSeq: 3 });
  const updates = tracker.consumeAll([
    start(0, 7), input(1, 'web'), answer(2, 7, 'earlier'),
    { type: 'assistant/chunk', seq: 3, data: { turn: 7, chunk: { type: 'reasoning-delta', text: 'old' } } },
    { type: 'assistant/chunk', seq: 3.5, data: { turn: 7, chunk: { type: 'reasoning-delta', text: 'web' } } },
    input(4, 'mine'), answer(5, 7, 'mine'), end(6, 7),
    start(7, 8), input(8, 'other'), answer(9, 8, 'other'), end(10, 8),
  ], { live: true });
  assert.equal(tracker.turn, 7);
  assert.equal(tracker.finished, true);
  assert.equal(tracker.answer, 'mine');
  assert.equal(tracker.lastSeq, 6);
  assert.equal(updates.some(u => u.type === 'reasoning'), false);
});

test('an unresolved prompt may be replayed, but cannot inherit a closed or subsequent turn', () => {
  const tracker = new HarnessReplyTracker({ promptRpcId: 'mine', afterSeq: 2 });
  const tail = [input(4, 'mine'), answer(5, 8, 'mine'), end(6, 8), start(7, 9), end(8, 9)];
  tracker.consumeAll([start(1, 7), end(2, 7), ...tail]);
  assert.equal(tracker.turn, null);
  assert.equal(tracker.lastSeq, 2);
  tracker.consumeAll([start(3, 8), ...tail]);
  assert.equal(tracker.finished, true);
  assert.equal(tracker.answer, 'mine');
});

test('replaying a partial page cannot borrow a later turn start from a previous poll', () => {
  const tracker = new HarnessReplyTracker({ promptRpcId: 'mine', afterSeq: 2 });
  const tail = [input(4, 'mine'), end(6, 8), start(7, 9), input(8, 'other')];
  tracker.consumeAll(tail);
  tracker.consumeAll([...tail, answer(9, 9, 'foreign'), end(10, 9)]);
  assert.equal(tracker.turn, null);
  assert.equal(tracker.answer, '');
  tracker.consumeAll([start(3, 8), ...tail]);
  assert.equal(tracker.turn, 8);
  assert.equal(tracker.finished, true);
});

test('a mid-turn reply cannot claim Web interactions or control that turn', async () => {
  const scope = {};
  const client = new HarnessClient({ workspace: '/tmp', apiProxy: {}, interactionScope: scope });
  const control = { owner: {}, key: 'weixin' };
  const events = [start(1, 7), input(2, 'web')];
  client.watchInteractions = async (_id, { ownership, onOpen }) => {
    ownership.reconnect = () => {};
    onOpen();
  };
  client.rpc = async (method, payload, _timeout, options) => {
    if (method === 'host.describe') return {};
    if (method === 'workspace.list') return { archivedSessionIds: [] };
    if (method === 'session.history') return { events: events.map(event => ({ event })) };
    assert.equal(method, 'session.prompt');
    events.push(input(3, options.rpcId));
    assert.equal(hasActiveHarnessInteractionOwner(scope, 's', events), false);
    assert.equal(await client.hasActiveTurn('s', control), false);
    events.push(answer(4, 7, 'reply'), end(5, 7));
    return { accepted: true };
  };
  assert.equal(await client.ask('s', 'hello', {
    control, onInteraction: () => assert.fail('foreign interaction'), signal: AbortSignal.timeout(2500),
  }), 'reply');
});

for (const midTurn of [false, true]) {
  test('Weixin backfills a missing start ' + (midTurn ? 'before' : 'after') + ' the prompt baseline', async () => {
    const client = new HarnessClient({ workspace: '/tmp', baseUrl: 'http://127.0.0.1:3080' });
    const calls = [];
    let rpcId;
    client.rpc = async (method, payload, _timeout, options) => {
      if (method === 'host.describe') return {};
      if (method === 'workspace.list') return { archivedSessionIds: [] };
      if (method === 'session.prompt') {
        assert.equal(rpcId, undefined);
        rpcId = options.rpcId;
        return { accepted: true };
      }
      assert.equal(method, 'session.history');
      if (!rpcId) return { events: [{ event: midTurn ? input(53, 'web') : end(0, 6) }] };
      calls.push(payload.beforeSeq);
      const events = payload.beforeSeq === undefined
        ? [input(53, 'web'), input(54, rpcId), answer(55, 7, 'mine'), end(56, 7)]
        : [start(1, 7), ...Array.from({ length: 51 }, (_, i) => input(i + 2, 'other'))];
      return { events: events.map(event => ({ event })), hasMore: true };
    };
    assert.equal(await client.ask('s', 'hello', { signal: AbortSignal.timeout(2500) }), 'mine');
    assert.deepEqual(calls, [undefined, 53]);
  });
}
