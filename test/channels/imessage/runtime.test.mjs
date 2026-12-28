import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { IMessageRuntime } from '../../../src/channels/imessage/runtime.mjs';
import { IMessageStateStore } from '../../../src/channels/imessage/state-store.mjs';

async function until(condition, message) {
  const end = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() >= end) assert.fail(message);
    await delay(10);
  }
}

function row(rowid, text, extra = {}) {
  return { rowid, guid: 'g' + rowid, text, sender: 'alice@example.test',
    chatGuid: 'iMessage;-;alice@example.test', isFromMe: false, ...extra };
}

async function setup(t, ask) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-imessage-'));
  const state = await new IMessageStateStore(join(home, 'state.json')).load();
  const rows = [], sent = [], polls = [], turns = [];
  const runtime = new IMessageRuntime({
    config: { platformId: 'bot' }, token: 'stub', state, pollIntervalMs: 10,
    createApi: () => ({
      getPermissions: async () => ({ database: 'granted', automation: 'granted' }),
      getLatestMessageRowId: async () => 0,
      listMessages: async ({ after, limit }) => {
        polls.push(after);
        return rows.filter(item => item.rowid > after).slice(0, limit);
      },
      sendText: async ({ text }) => { sent.push(text); },
    }),
    harness: {
      ensureRunning: async () => true,
      sessionExists: async () => true,
      createSession: async () => 'session',
      ask: async (sessionId, text, options) => {
        turns.push(text);
        return ask(sessionId, text, options);
      },
    },
  });
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();
  return { rows, sent, polls, turns, state, runtime };
}

async function approvalFixture(t) {
  const decisions = [];
  const gate = Promise.withResolvers();
  const fx = await setup(t, async (sessionId, text, options) => {
    if (text !== 'list plugins') return 'other answer';
    options.signal.addEventListener('abort', () => gate.resolve('cancelled'), { once: true });
    const interactionId = 'approval-1';
    await options.onInteraction({
      kind: 'approval', rpcId: 'request-1', interactionId, sessionId,
      payload: { type: 'approval/requested', sessionId, approvalId: interactionId,
        toolName: 'list_plugins', callId: 'call-1' },
      toolCall: { name: 'list_plugins', callId: 'call-1', arguments: '{}' },
      respond: async (result) => {
        decisions.push(result.value.outcome);
        gate.resolve(result.value.outcome);
        return { accepted: true };
      },
    });
    const outcome = await gate.promise;
    await options.onInteractionResolved({ kind: 'approval', sessionId, interactionId, outcome });
    return 'turn finished';
  });
  fx.rows.push(row(1, 'list plugins'));
  await until(() => fx.sent.some(text => text.includes('需要你的审批')), 'approval prompt never sent');
  return { ...fx, decisions, cancel: () => gate.resolve('cancelled') };
}

for (const [reply, outcome] of [['批准', 'allowed-once'], ['拒绝', 'rejected']]) {
  test('iMessage reads ' + reply + ' while the originating turn is waiting for approval', async (t) => {
    const fx = await approvalFixture(t);
    fx.rows.push(row(2, reply), row(3, reply, { guid: 'g2' }));
    await until(() => fx.decisions.length > 0, 'polling blocked behind the approval');
    await until(() => fx.state.cursor() === 3, 'cursor never caught up');
    assert.deepEqual(fx.turns, ['list plugins']);
    assert.deepEqual(fx.decisions, [outcome]);
    assert.ok(fx.sent.includes('turn finished'));
    assert.ok(!fx.sent.some(text => text.includes('该审批已处理')));
    assert.ok(fx.state.hasSeen('g2'));
  });
}

test('iMessage advances the read position across full pages and keeps ordinary turns in order', async (t) => {
  const gate = Promise.withResolvers();
  const fx = await setup(t, async (_, text, { signal }) => {
    if (text === 'one') {
      signal.addEventListener('abort', gate.resolve, { once: true });
      await gate.promise;
    }
    return text + '-done';
  });
  fx.rows.push(row(1, 'one'), row(2, 'two'));
  for (let i = 3; i <= 100; i++) fx.rows.push(row(i, 'ignored', { isFromMe: true }));
  fx.rows.push(row(101, 'three'));
  await until(() => fx.turns.length > 0 && fx.polls.includes(101), 'a pending task blocked later pages');
  assert.deepEqual(fx.turns, ['one']);
  assert.equal(fx.state.cursor(), 0, 'do not checkpoint past an unfinished row');
  gate.resolve();
  await until(() => fx.state.cursor() === 101, 'completed rows were not checkpointed');
  assert.deepEqual(fx.turns, ['one', 'two', 'three']);
  assert.deepEqual(fx.sent.filter(text => text.endsWith('-done')), ['one-done', 'two-done', 'three-done']);
});

test('iMessage does not submit a late reply to a cancelled approval', async (t) => {
  const fx = await approvalFixture(t);
  fx.cancel();
  await until(() => fx.sent.includes('turn finished'), 'turn did not finish after cancellation');
  fx.rows.push(row(2, '批准'));
  await until(() => fx.state.cursor() === 2, 'late reply not consumed');
  assert.deepEqual(fx.decisions, []);
  assert.deepEqual(fx.turns, ['list plugins']);
  assert.ok(fx.sent.some(text => text.includes('该审批已处理')));
});

test('iMessage restart rereads queued rows without repeating the interrupted turn', async (t) => {
  const fx = await setup(t, async (_, text, { signal }) => {
    if (text === 'one') {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    }
    return 'done';
  });
  fx.rows.push(row(1, 'one'), row(2, 'two'));
  await until(() => fx.turns.length && fx.polls.includes(2), 'second row was not queued');
  await fx.runtime.stop();
  assert.equal(fx.state.hasSeen('g2'), false, 'a queued message was discarded on shutdown');
  await fx.runtime.start();
  await until(() => fx.state.cursor() === 2, 'second row did not run after restart');
  assert.deepEqual(fx.turns, ['one', 'two']);
});
