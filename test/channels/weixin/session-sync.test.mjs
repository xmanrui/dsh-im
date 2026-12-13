import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDeliveryAdapter } from '../../../plugin-src/host/delivery-adapter.mjs';
import { createDeliveryService } from '../../../plugin-src/host/delivery-service.mjs';
import { createSessionSyncCoordinator } from '../../../plugin-src/host/session-sync-coordinator.mjs';
import { WeixinStateStore } from '../../../src/channels/weixin/state-store.mjs';
import { createWeixinApi } from '../../../src/channels/weixin/weixin-api.mjs';
import { WeixinController } from '../../../src/channels/weixin/weixin-controller.mjs';
import { WeixinRuntime } from '../../../src/channels/weixin/weixin-runtime.mjs';

const botId = 'wx_test';
const owner = 'mock-owner';
const conversationKey = `p2p:${owner}`;
const sessionId = 'web-session';
const target = { targetId: 'saved', kind: 'user', route: { toUserId: owner } };
const config = {
  botId, accountId: 'test@im.bot', ownerUserId: owner,
  baseUrl: 'https://ilinkai.weixin.qq.com/', tokenRef: 'mock-ref',
};

// #599: restore the saved Web session and login without receiving any new Weixin messages.
// Only the mock provider decides whether a send with the saved context is accepted.
async function restore(t, response) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-sync-'));
  const path = join(dir, 'state.json');
  const previous = await new WeixinStateStore(path).load();
  await previous.setSession(conversationKey, sessionId);
  await previous.bindContextTokens('mock-login');
  await previous.rememberContextToken({ userId: owner, contextToken: 'saved-context', seq: '7' });

  const sends = [];
  const api = createWeixinApi({
    async fetchImpl(url, { body, signal }) {
      if (url.pathname.endsWith('/getupdates')) {
        await once(signal, 'abort');
        throw signal.reason;
      }
      if (/\/(notifystart|notifystop)$/.test(url.pathname)) return Response.json({ ret: 0 });
      if (!url.pathname.endsWith('/sendmessage')) throw new Error(`Unexpected endpoint ${url.pathname}`);
      const { msg } = JSON.parse(body);
      sends.push([msg.to_user_id, msg.item_list[0].text_item.text, msg.context_token]);
      return Response.json(response);
    },
  });
  const state = await new WeixinStateStore(path).load();
  const logger = { warn() {}, error() {} };
  const controller = new WeixinController({
    api, logger,
    configStore: { list: () => [config], get: () => config, save() {}, remove() {} },
    credentials: { resolve: async () => ({ value: 'mock-login' }), set() {}, unset() {} },
    createRuntime: ({ config, token }) => new WeixinRuntime({
      api, config, token, state, logger, harness: { ensureRunning: async () => true },
    }),
  });
  const deliveryService = createDeliveryService({ logger });
  deliveryService.registerAdapter(createDeliveryAdapter({
    channel: 'weixin', coreController: controller, stateFor: () => state,
    workspaces: {
      has: (id) => id === botId,
      listBotIds: () => [botId],
      listDeliveryTargets: () => [target],
      listSessionSyncTargets: () => [{ botId, targetId: target.targetId, conversationKey }],
      deliveryTargetFor: () => target,
    },
  }));
  const sync = createSessionSyncCoordinator({
    deliveryService, logger,
    loadSettings: async () => ({ mirrorUserInput: true, deliverModelAnswers: true }),
  });
  t.after(async () => {
    sync.close();
    await controller.close();
    await rm(dir, { recursive: true, force: true });
  });
  await controller.initialize();

  async function webTurn(turn) {
    await sync.enqueue(sessionId, { type: 'turn/start', data: { turn } });
    await sync.enqueue(sessionId, {
      type: 'user/message', surfaceOp: 'append',
      data: { source: { kind: 'user', rpcId: 'web' }, content: [{ type: 'text', text: `Q${turn}` }] },
    });
    await sync.enqueue(sessionId, {
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `A${turn}` }] } },
    });
    await sync.enqueue(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    await sync.whenIdle();
  }
  return { controller, sends, state, webTurn };
}

test('restored Weixin sync sends both parts of a Web turn with the saved context before any inbound', async (t) => {
  const { sends, state, webTurn } = await restore(t, { ret: 0 });
  await webTurn(1);
  assert.deepEqual(sends, [[owner, 'Q1', 'saved-context'], [owner, 'A1', 'saved-context']]);
  assert.deepEqual(state.snapshot().recentOutboundMessages.map((entry) => entry.text), ['Q1', 'A1']);
});

test('rejected Weixin mirrors remain unconfirmed even if the bot reconnects successfully', async (t) => {
  const { controller, sends, state, webTurn } = await restore(t, { ret: -2, errmsg: 'prepare failed' });
  for (const turn of [1, 2]) {
    if (turn === 2) await controller.reconnectBot(botId);
    await webTurn(turn);
    const [account] = controller.status().bots;
    assert.equal(account.connected, true);
    assert.equal(account.lastMessageError.reason, 'WEIXIN_SEND_FAILED');
    assert.match(account.lastMessageError.message, /provider=-2/);
    assert.doesNotMatch(account.lastMessageError.message, /prepare failed|mock-login|saved-context|mock-owner/);
    assert.deepEqual(state.snapshot().recentOutboundMessages, []);
  }
  // No blind retry and no orphaned answer after a rejected input mirror.
  assert.deepEqual(sends, [[owner, 'Q1', 'saved-context'], [owner, 'Q2', 'saved-context']]);
});
