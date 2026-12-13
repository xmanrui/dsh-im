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
        { id: 's1', status: 'pending', name: 'GITHUB_TOKEN', purpose: 'push' },
        { id: 's2', status: 'answered', name: 'OLD' },
        { id: 's3', status: 'pending', roomId: 'room-1', name: 'GROUP' },
      ],
    },
  }));
  const requests = await client.secretRequests('session-one');
  // Only a pending request of this chat is something the chat may show.
  assert.deepEqual(requests.map((request) => request.id), ['s1']);
});

test('a client reads the view shown for a Bot session', async () => {
  const client = createDsBotClient(dsBotContext({
    bots: [BOT],
    views: { bot_one: { id: 'v1', title: '构建结果' } },
  }));
  assert.equal((await client.view('session-one'))?.id, 'v1');
  assert.equal(await client.view('session-unknown'), null);
});

test('a client reports no records rather than throwing when DS Bot has none', async () => {
  const client = createDsBotClient(dsBotContext({ bots: [BOT] }));
  assert.deepEqual(await client.secretRequests('session-one'), []);
  assert.equal(await client.view('session-one'), null);
});

/** A delivery service that records what reached the chat. */
function noticeService({ secrets = [], view = null } = {}) {
  const sent = [];
  return {
    sent,
    listDsBotSessions: async () => [{ sessionId: 'session-one' }],
    listSessionSyncTargets: async () => [{ botId: 'bot_one', targetId: 'tgt_one' }],
    sendSessionSyncText: async (botId, targetId, sessionId, text) => {
      sent.push({ botId, targetId, sessionId, text });
      return { sent: true };
    },
    dsBot: {
      secretRequests: async () => secrets,
      view: async () => view,
    },
  };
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
