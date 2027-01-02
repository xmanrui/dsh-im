import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HarnessClient, HarnessReplyTracker } from '../../../src/channels/shared/harness-client.mjs';
import { imIntermediateProgress } from '../../../src/channels/shared/im-intermediate-progress.mjs';
import { askInWorkspaceSession } from '../../../src/channels/shared/workspace-session.mjs';

const enabled = { deliverIntermediateProgress: true, progressIntervalMinutes: 5 };
function store() {
  const listeners = new Set();
  return {
    listeners,
    get: async () => enabled,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(value) { for (const listener of listeners) listener(value); },
  };
}
const input = (rpcId) => ({ seq: 1, type: 'user/message', data: { turn: 1, source: { rpcId } } });
const message = (step, text, tool = false) => ({
  seq: step + 1, type: 'assistant/message', surfaceOp: 'append',
  data: { step, turn: 1, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'hidden' }, { type: 'text', text },
    ...(tool ? [{ type: 'tool-call', arguments: 'secret' }] : []),
  ] } },
});

test('IM batches only the accepted prompt, retries failed prose and forgets disabled batches', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const settings = store();
  const sent = [];
  const reports = await imIntermediateProgress({
    store: settings, stopped: () => false, bound: () => true,
    send(text) { sent.push(text); if (sent.length === 1) throw new Error('offline'); },
  });
  t.after(() => reports.close());
  const tracker = new HarnessReplyTracker({ promptRpcId: 'ok' });
  tracker.consumeAll([input('wrong'), message(1, 'wrong', true)], { reports });
  tracker.consumeAll([input('ok'), message(1, 'one', true), message(2, 'two', true)], { reports });
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(300_000);
    await setImmediate();
  }
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.match(sent[0], /one\n\ntwo$/u);
  assert.doesNotMatch(sent[0], /hidden|secret|wrong/u);
  tracker.consumeAll([message(3, 'discard', true)], { reports });
  settings.set({ deliverIntermediateProgress: false });
  settings.set(enabled);
  tracker.consumeAll([message(4, 'late'), message(5, 'answer')], { reports });
  reports.end();
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.equal(sent.length, 2);
  const result = await reports.finish(tracker.finalAnswer);
  assert.match(result, /late\n\nanswer$/u);
  assert.doesNotMatch(result, /discard|one|two|hidden|secret/u);
  reports.close();
  assert.equal(settings.listeners.size, 0);
});

test('IM workspace merges one final reply and suppresses per-step previews', async () => {
  const settings = store();
  const harness = new HarnessClient({ baseUrl: 'http://localhost', deliverySyncStore: settings });
  harness.ensureRunning = async () => true;
  harness.sessionExists = async () => true;
  let prompt;
  harness.rpc = async (method, payload, timeout, options) => {
    if (method === 'workspace.list') return { items: [], archivedSessionIds: [] };
    if (method === 'session.prompt') { prompt = options.rpcId; return {}; }
    if (method === 'session.history') return { events: prompt ? [
      input(prompt), message(1, 'progress', true), message(2, 'answer'),
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ].map((event) => ({ event })) : [] };
    throw new Error(method);
  };
  const previews = [];
  const { answer } = await askInWorkspaceSession({
    harness, state: { sessionFor: () => 'session' }, key: 'chat', text: 'test',
    onNotice: (text) => previews.push(text),
    askOptions: { progressMode: 'all', onUpdate: (update) => previews.push(update) },
  });
  assert.deepEqual(previews, []);
  assert.match(answer, /progress\n\nanswer$/u);
  assert.doesNotMatch(answer, /hidden|secret/u);
  assert.equal(settings.listeners.size, 0);
});
