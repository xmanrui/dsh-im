import assert from 'node:assert/strict';
import test from 'node:test';

import { createDsBotClient } from '../plugin-src/host/ds-bot-client.mjs';
import { installDsBotNoticeSync } from '../plugin-src/host/ds-bot-notice-sync.mjs';

/** A Host whose `/api/bot` state answers with the given document. */
function dsBotContext(state) {
  const ctx = {
    connection: {
      createSharedFetchHandler: () => ({
        fetch: async () => ({
          ok: true,
          json: async () => ({ ok: true, value: state }),
        }),
      }),
    },
  };
  return ctx;
}

const BOT = { id: 'bot_one', name: 'Chief', sessionId: 'session-one' };

test('a client reads the pending secret requests of a Bot session', async () => {
  const client = createDsBotClient(dsBotContext({
    bots: [BOT],
    secretRequests: {
      bot_one: [
        { id: 's1', status: 'pending', name: 'GITHUB_TOKEN', purpose: 'push', value: 'private' },
        { id: 's2', status: 'answered', name: 'OLD' },
        { id: 's3', status: 'pending', roomId: 'room-1', name: 'GROUP' },
        { id: 's4', status: 'pending', sessionId: 'previous', name: 'OLD_CHAT' },
        { id: 's5', status: 'pending', sessionId: BOT.sessionId, name: 'EXISTING', kind: 'allow' },
        { id: 's6', status: 'pending', sessionId: BOT.sessionId, kind: 'fill', delivery: 'ref' },
        { id: 's7', status: 'pending', kind: 'unknown' },
        { id: 's8', status: 'pending', delivery: 'unknown' },
      ],
    },
  }));
  const requests = await client.secretRequests('session-one');
  // Only a pending request of this chat is something the chat may show.
  assert.deepEqual(requests, [
    { id: 's1', dsBotId: 'bot_one', name: 'GITHUB_TOKEN', purpose: 'push', kind: 'fill', delivery: 'vault' },
    { id: 's5', dsBotId: 'bot_one', name: 'EXISTING', kind: 'allow', delivery: 'vault' },
    { id: 's6', dsBotId: 'bot_one', kind: 'fill', delivery: 'ref' },
  ]);
});

test('a client reads the view shown for a Bot session', async () => {
  const client = createDsBotClient(dsBotContext({
    bots: [BOT],
    views: { bot_one: { id: 'v1', title: '构建结果', data: 'private' } },
  }));
  assert.deepEqual(await client.view('session-one'), { id: 'v1', title: '构建结果' });
  assert.equal(await client.view('session-unknown'), null);
});

test('a client reports no records rather than throwing when DS Bot has none', async () => {
  const client = createDsBotClient(dsBotContext({ bots: [BOT] }));
  assert.deepEqual(await client.secretRequests('session-one'), []);
  assert.equal(await client.view('session-one'), null);
});

/** A delivery service that records what reached the chat. */
function noticeService({ secrets = [], view = null, cards = false } = {}) {
  const sent = [];
  const service = {
    sent,
    listDsBotSessions: async () => [{ sessionId: 'session-one' }],
    listSessionSyncTargets: async () => [{ channel: 'feishu', botId: 'bot_one', targetId: 'tgt_one' }],
    sendSessionSyncText: async (botId, targetId, sessionId, text) => {
      sent.push({ botId, targetId, sessionId, text });
      return { sent: true };
    },
    dsBot: {
      secretRequests: async () => secrets,
      view: async () => view,
    },
  };
  if (cards) {
    service.deliverSecretCard = async ({ botId, targetId }, sessionId, request, cardJson) => {
      sent.push({ botId, targetId, sessionId, card: cardJson });
      return { sent: true };
    };
  }
  return service;
}

/** A ctx with the session event channel the installer subscribes to. */
function watchContext() {
  const listeners = [];
  return {
    ctx: {
      on(event, handler) {
        listeners.push({ event, handler });
        return () => {};
      },
      effect(effect) { effect(); },
    },
    emit(event) {
      for (const listener of listeners) if (listener.event === 'session/event') listener.handler({ id: 'session-one' }, event);
    },
  };
}

test('a pending secret request reaches the chat once, without its value', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'GITHUB_TOKEN', purpose: 'push' }],
  });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service);

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1, 'one notice per request');
  assert.match(service.sent[0].text, /GITHUB_TOKEN/);
  assert.match(service.sent[0].text, /密钥/);
  // The notice must never carry the secret itself.
  assert.doesNotMatch(service.sent[0].text, /value|secret-value/);
});

test('the same request is not announced twice across turns', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }],
  });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service);

  emit({ type: 'turn/end' });
  await sync.ready;
  emit({ type: 'turn/end' });
  emit({ type: 'turn/end' });
  await sync.refresh();

  assert.equal(service.sent.length, 1, 'a request is announced exactly once');
});

test('a settled request is forgotten so a new one is announced', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'FIRST' }],
  });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service);
  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();
  assert.equal(service.sent.length, 1);

  // The first request settles; a later, different one appears.
  service.dsBot.secretRequests = async () => [{ id: 's2', status: 'pending', name: 'SECOND' }];
  emit({ type: 'turn/end' });
  await sync.refresh();

  assert.equal(service.sent.length, 2);
  assert.match(service.sent[1].text, /SECOND/);
});

test('a shown view reaches the chat once per view id', async () => {
  const service = noticeService({ view: { id: 'v1', title: '构建结果' } });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service);

  emit({ type: 'turn/end' });
  await sync.ready;
  assert.equal(service.sent.length, 1);
  assert.match(service.sent[0].text, /构建结果/);

  // The same view on a later turn is not re-announced.
  emit({ type: 'turn/end' });
  await sync.refresh();
  assert.equal(service.sent.length, 1);

  // A different view is a new notice.
  service.dsBot.view = async () => ({ id: 'v2', title: '第二张' });
  emit({ type: 'turn/end' });
  await sync.refresh();
  assert.equal(service.sent.length, 2);
  assert.match(service.sent[1].text, /第二张/);
});

test('each failed destination retries independently for a secret and a view', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }], view: { id: 'v1', title: '结果' },
  });
  const targets = ['first', 'second'].map((targetId) => ({ channel: 'qq', botId: 'bot_one', targetId }));
  service.listSessionSyncTargets = async () => targets;
  const attempts = [];
  let unavailable = true;
  service.sendSessionSyncText = async (_botId, targetId, _sessionId, text) => {
    attempts.push([targetId, text.includes('TOKEN') ? 'secret' : 'view']);
    if (targetId === 'second' && unavailable) throw new Error('temporary failure');
  };
  const sync = installDsBotNoticeSync(watchContext().ctx, service, { logger: { warn() {} } });
  await sync.ready;
  unavailable = false;
  await sync.refresh();
  await sync.refresh();
  assert.deepEqual(attempts, [
    ['first', 'secret'], ['second', 'secret'], ['first', 'view'], ['second', 'view'],
    ['second', 'secret'], ['second', 'view'],
  ]);
  targets.push({ channel: 'qq', botId: 'bot_one', targetId: 'new' });
  await sync.refresh();
  assert.deepEqual(attempts.slice(6), [['new', 'secret'], ['new', 'view']]);
  sync.close();
});

test('a transient state read failure cannot clear delivered notices', async () => {
  const service = noticeService({ secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }] });
  const sync = installDsBotNoticeSync(watchContext().ctx, service);
  await sync.ready;
  const read = service.dsBot.secretRequests;
  service.dsBot.secretRequests = async () => { throw new Error('unavailable'); };
  await sync.refresh();
  service.dsBot.secretRequests = read;
  await sync.refresh();
  assert.equal(service.sent.length, 1);
  sync.close();
});

test('an unbound session is never announced', async () => {
  const service = noticeService({ secrets: [{ id: 's1', status: 'pending', name: 'X' }] });
  service.listSessionSyncTargets = async () => [];
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service);

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 0);
});


test('a channel with a card builder gets a card instead of the text notice', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN', purpose: 'push' }],
    cards: true,
  });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service, {
    channelCards: { feishu: ({ requestId, name, purpose }) => JSON.stringify({ requestId, name, purpose }) },
  });

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1);
  const delivered = service.sent[0];
  assert.ok(delivered.card, 'the card path is used when the channel supports it');
  assert.equal(delivered.text, undefined, 'no text is sent alongside the card');
  const card = JSON.parse(delivered.card);
  assert.equal(card.requestId, 's1');
  assert.equal(card.name, 'TOKEN');
  // The card body carries a description, never the value.
  assert.doesNotMatch(delivered.card, /secret-value|value/);
});

test('a card builder that throws falls back to the text notice', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }],
    cards: true,
  });
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service, {
    channelCards: { feishu: () => { throw new Error('card build failed'); } },
  });

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1);
  assert.ok(service.sent[0].text, 'the plain text notice still reaches the chat');
  assert.match(service.sent[0].text, /TOKEN/);
});

test('a channel without a card builder still receives the text notice', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }],
    cards: true,
  });
  const { ctx, emit } = watchContext();
  // No card builder for this chat's channel.
  const sync = installDsBotNoticeSync(ctx, service, { channelCards: { slack: () => '{}' } });

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1);
  assert.ok(service.sent[0].text);
  assert.match(service.sent[0].text, /TOKEN/);
});

test('a card target that cannot be described falls back to text', async () => {
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }],
    cards: true,
  });
  service.deliverSecretCard = async () => { throw Object.assign(new Error('nope'), { code: 'capability-unavailable' }); };
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service, {
    channelCards: { feishu: ({ requestId }) => JSON.stringify({ requestId }) },
  });

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1);
  assert.ok(service.sent[0].text, 'text is the fallback when a card target is unavailable');
});

test('a card create with an unknown outcome is never followed by another write', async () => {
  const service = noticeService({ secrets: [{ id: 's1' }], cards: true });
  let count = 0;
  service.deliverSecretCard = async () => {
    count += 1;
    throw Object.assign(new Error('timeout'), { code: 'send-result-unknown' });
  };
  const sync = installDsBotNoticeSync(watchContext().ctx, service, {
    channelCards: { feishu: () => '{}' }, logger: { warn() {} },
  });
  await sync.ready;
  await sync.refresh();
  assert.equal(count, 1);
  assert.deepEqual(service.sent, []);
  sync.close();
});

test('only a saved or allowed secret is accepted and returned without private fields', async () => {
  const calls = [];
  let result;
  const client = createDsBotClient({ connection: { createSharedFetchHandler: () => ({
    fetch: async (request) => {
      calls.push(await request.json());
      return Response.json(result);
    },
  }) } });
  await assert.rejects(client.answerSecretRequest('s1', '  '), { code: 'secret-value-required' });
  assert.equal(calls.length, 0);
  for (const status of ['saved', 'allowed']) {
    result = { ok: true, value: { status, value: 'private' } };
    assert.deepEqual(await client.answerSecretRequest('s1', ' value '), { status });
    assert.deepEqual(calls.at(-1), { endpoint: 'secret-set', payload: { requestId: 's1', value: ' value ', scope: 'bot' } });
  }
  result = { ok: true, value: { status: 'unknown' } };
  await assert.rejects(client.answerSecretRequest('s1', 'value'), { code: 'secret-request-not-saved' });
  result = { ok: false, error: { code: 'bot/stale' } };
  await assert.rejects(client.answerSecretRequest('s1', 'value'), { code: 'interaction-not-pending' });
  result = { ok: false, error: { code: 'private', message: 'private' } };
  await assert.rejects(client.answerSecretRequest('s1', 'value'), (error) => {
    assert.equal(error.code, 'ds-bot-unavailable');
    assert.doesNotMatch(String(error) + JSON.stringify(error), /private/);
    return true;
  });
});

test('a synced chat that has no card route still gets the text notice', async () => {
  // A DS Bot binding is a synced chat without a saved delivery target, so the
  // channel cannot fingerprint it for a card.
  const service = noticeService({
    secrets: [{ id: 's1', status: 'pending', name: 'TOKEN' }],
    cards: true,
  });
  service.deliverSecretCard = async () => null;
  const { ctx, emit } = watchContext();
  const sync = installDsBotNoticeSync(ctx, service, {
    channelCards: { feishu: ({ requestId }) => JSON.stringify({ requestId }) },
  });

  emit({ type: 'turn/end' });
  await sync.ready;
  await sync.refresh();

  assert.equal(service.sent.length, 1);
  assert.ok(service.sent[0].text, 'text is used when the chat has no card route');
  assert.equal(service.sent[0].card, undefined);
});
