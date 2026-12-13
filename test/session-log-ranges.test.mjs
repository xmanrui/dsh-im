import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarnessSessionExecutors } from '../plugin-src/host/harness-session-coordinator.mjs';
import { installSessionTitlePrefix } from '../plugin-src/host/session-title-prefix.mjs';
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

test('a restored long Session finds its first own IM source and newest title, then uses live events', async () => {
  const { session, stored, ranges } = longSession();
  const handlers = {};
  session.header = { parentSession: 'parent' };
  session.inheritedEventCount = 1000;
  stored.set(2, { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: rpcId.replace('weixin', 'qq') } } });
  stored.set(1001, { seq: 1001, type: 'user/message', data: prompt });
  session.append('session/title', title);
  const controller = installSessionTitlePrefix({
    sessions: { list: () => [session], get: () => session },
    on(name, handler) { handlers[name] = handler; },
  });
  await controller.whenIdle();
  assert.equal(stored.get(session.seq - 1).data.title, '微信 · Task');
  assert.ok(ranges.length <= 2);
  ranges.length = 0;
  handlers['session/event'](session, session.append('user/message', prompt));
  const end = session.seq;
  await controller.whenIdle();
  assert.equal(session.seq, end, 'no duplicate decoration on a follow-up');
  handlers['session/event'](session, session.append('session/title', { ...title, title: 'Updated' }));
  await controller.whenIdle();
  assert.equal(stored.get(session.seq - 1).data.title, '微信 · Updated');
  assert.deepEqual(ranges, []);
  controller.close();
});

test('a rename during paged title recovery wins over the old title', async () => {
  const { session, stored, ranges } = longSession();
  stored.set(0, { seq: 0, type: 'user/message', data: prompt });
  stored.set(1, { seq: 1, type: 'session/title', data: title });
  const handlers = {};
  const controller = installSessionTitlePrefix({
    sessions: { list: () => [session], get: () => session },
    on(name, handler) { handlers[name] = handler; },
  });
  await Promise.resolve();
  assert.ok(ranges.length <= 2, 'cold search yields to the host');
  handlers['session/event'](session, session.append('session/title', { ...title, title: 'Manual' }));
  await controller.whenIdle();
  assert.equal(stored.get(session.seq - 1).data.title, '微信 · Manual');
  assert.ok(ranges.length <= 2, 'no need to finish scanning old pages');
  controller.close();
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
