import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { DiscordHarnessClient } from '../../../src/channels/discord/harness-client.mjs';
import { classifyMessageFailure, publicMessageFailure } from '../../../src/channels/shared/message-failure.mjs';

function turn(rpcId, turn, text) {
  return [
    ['turn/start', { turn }],
    ['user/message', { source: { kind: 'user', rpcId } }],
    ['assistant/message', { turn, message: { content: [{ type: 'text', text }] } }],
    ['turn/end', { turn, reason: 'completed' }],
  ].map(([type, data], i) => ({ event: { type, data, seq: 10 * turn + i } }));
}

function fixture(t, { code = 'gateway/internal', message = 'private failure', history }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ok = (rpcId, value) => ({ rpcId, result: { ok: true, value } });
  const prompts = [];
  let reads = 0;
  const client = new DiscordHarnessClient({ apiProxy: {
    host: { describe: ({ rpcId }) => ok(rpcId, {}) },
    workspace: { list: ({ rpcId }) => ok(rpcId, { archivedSessionIds: [] }) },
    sessions: {
      prompt({ rpcId }) {
        prompts.push(rpcId);
        if (code === null) return ok(rpcId, { accepted: true });
        if (code === 'ECONNRESET') throw Object.assign(new Error('reset'), { code });
        return { rpcId, result: { ok: false, error: { code, message } } };
      },
      history({ rpcId, payload }) {
        assert.equal(payload.sessionId, 'bound-session');
        const events = prompts.length ? history(prompts[0], ++reads) : [];
        return ok(rpcId, { events });
      },
    },
  } });
  return {
    prompts, get reads() { return reads; },
    ask: (signal) => client.ask('bound-session', 'private prompt', { signal }).catch(error => error),
    async tick(ms) { t.mock.timers.tick(ms); await setImmediate(); },
  };
}

for (const code of ['gateway/internal', 'internal', 'gateway/result-invalid', 'session/agent-busy', 'ECONNRESET']) {
  test(`Discord recovers a completed turn after ${code} without resubmitting or borrowing another answer`, async t => {
    const f = fixture(t, { code, message: 'prompt rejected', history: id => [
      ...turn('other', 1, 'wrong answer'), ...turn(id, 2, 'mine'), ...turn('later', 3, 'another answer'),
    ] });
    const result = f.ask();
    await setImmediate();
    await f.tick(300);
    assert.equal(await result, 'mine');
    assert.equal(f.reads, 1, 'the confirming page already contains the answer');
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], /^discord-/u);
  });
}

test('Discord waits for a delayed inbox receipt, then tracks only that prompt', async t => {
  const f = fixture(t, { history(id, read) {
    if (read === 1) return turn('unrelated', 1, 'not mine');
    if (read === 2) return [{ type: 'agent/inbox/spliced', seq: 14, data: {
      target: 'next-turn', start: 0, inserted: [{ source: { rpcId: id } }],
    } }];
    return turn(id, 2, 'queued answer');
  } });
  const result = f.ask();
  await setImmediate();
  await f.tick(2_000);
  assert.equal(f.reads, 2);
  await f.tick(300);
  assert.equal(await result, 'queued answer');
  assert.equal(f.prompts.length, 1);
});

test('unrelated turns and failed probes preserve the original submit error and safe diagnostics', async t => {
  const f = fixture(t, {
    message: 'resume failed for session "private-id": RemoteError: tool-subagent: toolFilter is no longer supported; private-config',
    history(_id, read) {
      if (read % 2) throw new Error('private lookup error');
      return turn('other', 1, 'wrong answer');
    },
  });
  const result = f.ask();
  await setImmediate();
  for (let i = 0; i < 4; i++) await f.tick(2_000);
  const error = await result;
  assert.equal(error.code, 'gateway/internal');
  assert.equal(f.prompts.length, 1);
  assert.equal(f.reads, 5);
  const failure = publicMessageFailure(classifyMessageFailure(error));
  assert.equal(failure.details.stage, 'prompt.submit');
  assert.equal(failure.details.submissionState, 'unknown');
  assert.equal(failure.details.reason, 'session-resume-failed');
  assert.equal(failure.details.causeMessage, 'tool-subagent: toolFilter is no longer supported');
  assert.doesNotMatch(JSON.stringify(failure), /private|wrong answer/u);
});

for (const code of ['gateway/input-invalid', 'session/agent-busy', 'session/attachment-invalid']) {
  test(`a definite ${code} rejection does not poll history`, async t => {
    const f = fixture(t, { code, history: () => [] });
    assert.equal((await f.ask()).code, code);
    assert.equal(f.reads, 0);
    assert.equal(f.prompts.length, 1);
  });
}

test('an accepted Discord prompt survives a transient reply history error', async t => {
  const f = fixture(t, { code: null, history(id, read) {
    if (read === 1) throw new Error('temporarily unavailable');
    return turn(id, 1, 'recovered');
  } });
  const result = f.ask();
  await setImmediate();
  await f.tick(300);
  await f.tick(300);
  assert.equal(await result, 'recovered');
  assert.equal(f.reads, 2);
  assert.equal(f.prompts.length, 1);
});

test('cancellation while confirming an internal error stops polling immediately', async t => {
  const controller = new AbortController();
  const f = fixture(t, { history: () => [] });
  const result = f.ask(controller.signal);
  await setImmediate();
  controller.abort(new Error('cancelled'));
  assert.equal(await result, controller.signal.reason);
  assert.equal(f.reads, 1);
  assert.equal(f.prompts.length, 1);
});
