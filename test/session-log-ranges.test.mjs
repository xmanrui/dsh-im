import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarnessSessionExecutors } from '../plugin-src/host/harness-session-coordinator.mjs';
import { sessionChannelProjection } from '../plugin-src/host/session-channel-projection.mjs';
import { GroupHistoryAccessRegistry } from '../src/channels/shared/group-history-access.mjs';
import { OutboundArtifactRegistry } from '../src/channels/shared/semantic/artifact.mjs';

// Sparse storage makes the regression deterministic: count materialized events
// instead of relying on timing, GC or a particular log compression ratio.
function longSession() {
  const stored = new Map();
  const ranges = [];
  const session = {
    id: 'long-session', seq: 46_000,
    append(type, data) {
      const event = { type, data, seq: this.seq++ };
      stored.set(event.seq, event);
      return event;
    },
    snapshotEvents(from, to) {
      ranges.push([from, to]);
      assert.ok(Number.isSafeInteger(from) && from >= 0);
      assert.ok(Number.isSafeInteger(to) && to <= this.seq && to - from <= 256 && to > from);
      return Object.freeze(Array.from({ length: to - from }, (_, i) =>
        stored.get(from + i) ?? { seq: from + i, type: 'step/start' }));
    },
  };
  return { session, stored, ranges };
}

const rpcId = 'weixin-00000000-0000-4000-8000-000000000000';
const prompt = { source: { kind: 'user', rpcId } };
const title = { title: 'Task', source: { kind: 'user' }, messageSeqs: [] };

test('the channel projection uses a long Session’s own events without requesting any snapshots', () => {
  const { session, ranges } = longSession();
  const { init, apply, wire } = sessionChannelProjection;
  let state = init({ id: session.id, parentSession: 'parent' }, 1000);
  state = apply(state, { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: rpcId.replace('weixin', 'qq') } } });
  assert.equal(wire.view(state), null);
  state = apply(state, { seq: 1001, type: 'user/message', data: prompt });
  const end = session.seq;
  for (const event of [session.append('session/title', title), session.append('user/message', prompt),
    session.append('session/title', { ...title, title: 'Manual' })]) {
    assert.equal(apply(state, event), state);
  }
  assert.equal(wire.view(state), 'weixin');
  assert.equal(session.seq, end + 3);
  assert.deepEqual(ranges, []);
});

test('a long active turn remains controllable across pages, without reading earlier turns', () => {
  const { session, ranges } = longSession();
  const agent = { session, status: 'running', cancel() {} };
  const { controlExecutor } = createHarnessSessionExecutors({ get: () => ({ get: () => agent }) });
  const stop = () => controlExecutor({ sessionId: session.id, expectedTurn: 7, promptRpcId: rpcId, action: 'stop' });
  session.append('turn/start', { turn: 7 });
  session.append('user/message', prompt);
  session.seq += 700;
  assert.equal(stop(), true);
  assert.ok(ranges.every(([from]) => from >= 46_000 - 256));
  session.append('turn/end', { turn: 7 });
  assert.equal(stop(), false);
  session.append('turn/start', { turn: 8 });
  assert.equal(stop(), false);
});

test('artifact and group ownership survive a long turn, and expire at its end', () => {
  const { session, ranges } = longSession();
  const files = new OutboundArtifactRegistry();
  const groups = new GroupHistoryAccessRegistry();
  const group = { groupId: 'group', store: { query() {} } };
  const closeGroup = groups.open(session.id, rpcId, group);
  const closeFiles = files.openConsumer(session.id, rpcId);
  session.append('turn/start', { turn: 7 });
  const message = session.append('user/message', prompt);
  session.seq += 300;
  groups.observe(session, message);
  files.observeSessionEvent(session, message);
  assert.equal(groups.resolve(session), group);
  assert.equal(files.hasActiveConsumer(session), true);
  ranges.length = 0;
  assert.equal(groups.resolve(session), group);
  assert.deepEqual(ranges, []);
  const end = session.append('turn/end', { turn: 7 });
  files.observeSessionEvent(session, end);
  assert.equal(files.hasActiveConsumer(session), false);
  assert.equal(groups.resolve(session), null);
  assert.deepEqual(ranges, [[session.seq - 1, session.seq]]);
  closeFiles();
  closeGroup();
});
