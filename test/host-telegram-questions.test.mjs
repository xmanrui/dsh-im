import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { modernHarnessApi } from '../plugin-src/host/modern-harness-api.mjs';
import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';
import { createBindingAnnouncer } from '../plugin-src/host/channels/shared/binding-events.mjs';
import { getDeliverySyncSettingsStore } from '../src/channels/shared/delivery-sync-settings-store.mjs';
import { DeliveryService } from '../plugin-src/host/delivery-service.mjs';
import { BotWorkspaceStore } from '../src/channels/shared/bot-workspace-store.mjs';
import { TelegramController } from '../src/channels/telegram/telegram-controller.mjs';
import { TelegramRuntime } from '../src/channels/telegram/telegram-runtime.mjs';
import { TelegramStateStore } from '../src/channels/telegram/state-store.mjs';
import { directAccessPolicy } from './channels/access-policy-fixture.mjs';

const botId = 'telegram_test';
const sessionId = 'goal-session';
const key = 'direct:88';
const choice = { id: 'choice', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] };
const answer = { answers: [{ id: 'choice', selected: ['Yes'] }] };

async function until(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail('Expected Telegram event did not arrive');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Use the real Host question listener, stores, delivery adapter, controller,
// runtime, poll loop, callback normalization and bridge. Fake only the transports.
async function fixture(t, { sendGate, ackGate, failCard, failText } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-telegram-question-'));
  const workspaces = await new BotWorkspaceStore(join(dir, 'workspaces.json'), { defaultWorkspace: dir }).load();
  await workspaces.ensure(botId);
  const state = await new TelegramStateStore(join(dir, 'state.json')).load();
  await state.setSession(key, sessionId);
  const sends = [], edits = [], prompts = [], acks = [], logs = [];
  const logger = { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) };
  const policy = directAccessPolicy({ users: [{ id: '88' }] });
  const config = { botId, platformId: '123456789', tokenRef: 'test', username: 'HarnessBot' };
  const harness = {
    async ensureRunning() {}, async sessionExists() { return true; },
    async ask(...args) { prompts.push(args); return 'ordinary answer'; },
  };
  let poll;
  const transport = {
    async getMe() { return { id: 123456789, is_bot: true }; },
    async getWebhookInfo() { return { url: '' }; },
    async setMessageReaction() {}, async sendChatAction() {},
    async deleteMyCommands() {}, async setMyCommands() {}, async setChatMenuButton() {},
    async getUpdates({ timeout, signal }) {
      if (!timeout) return [];
      const read = Promise.withResolvers();
      poll = read;
      const stop = () => read.resolve([]);
      signal.addEventListener('abort', stop, { once: true });
      try { return await read.promise; }
      finally { signal.removeEventListener('abort', stop); }
    },
    async sendMessage(request) {
      const message_id = 700 + sends.length;
      sends.push(request);
      await request.beforeDispatch?.();
      if (request.replyMarkup) await sendGate?.promise;
      if (request.replyMarkup ? failCard : failText) throw new Error('delivery unavailable');
      return { message_id };
    },
    async editMessageReplyMarkup(request) { edits.push(request); },
    async answerCallbackQuery(request) { acks.push(request); await ackGate?.promise; },
  };
  const runtime = new TelegramRuntime({
    config, state, accessPolicy: policy, harness, token: 'fake', logger,
    createHttpTransport: () => ({ async destroy() {} }), createApi: () => transport,
  });
  const controller = new TelegramController({
    configStore: { list: () => [config], get: () => config, async save() {}, async remove() {} },
    credentials: { async resolve() { return { value: 'fake' }; }, async set() {}, async unset() {} },
    createRuntime: async () => runtime, logger,
  });
  const listeners = new Map();
  const ctx = {
    root: {}, logger, typertGateway: { invoke() {}, stream() {} }, inject() {},
    on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event); },
  };
  let service;
  await createImHostPlugin({
    createDeliveryService(options) { return service = new DeliveryService(options); },
  }).apply(ctx, { dshHome: dir });
  const settings = getDeliverySyncSettingsStore({ dshHome: dir });
  await settings.set({ deliverModelAnswers: true });
  createBindingAnnouncer({
    channel: 'telegram', emit: (event, payload) => listeners.get(event)?.(payload),
  }).wrap(botId, state);
  service.registerAdapter(createDeliveryAdapter({
    channel: 'telegram', workspaces, coreController: controller, stateFor: async () => state,
  }));
  await service.createTarget(botId, { targetId: 'dm', kind: 'chat', route: { chatId: '88' } });
  await service.setSessionSync(botId, 'dm', true);
  const api = modernHarnessApi(ctx, { deliveryService: service });
  t.after(async () => {
    sendGate?.resolve();
    ackGate?.resolve();
    api.dispose();
    await controller.close();
    // Drain the state store after the last queued reply and cursor update.
    await state.persist();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await controller.initialize();
  assert.equal(runtime.status.ready, true);

  let seq = 10;
  const chat = { id: 88, type: 'private' };
  const update = async (value) => {
    await until(() => poll);
    const current = poll;
    poll = null;
    current.resolve([{ update_id: seq++, ...value }]);
    await until(() => poll);
  };
  const offer = service.presentSessionSyncQuestion.bind(service);
  let offered;
  service.presentSessionSyncQuestion = (...args) => {
    const delivery = offer(...args);
    offered.resolve({ delivery, interaction: args[1] });
    return delivery;
  };
  return {
    sends, edits, acks, prompts, logs, policy, state, service, runtime, harness, settings,
    async ask(questions = [choice]) {
      const turn = new AbortController();
      const native = Promise.withResolvers();
      // The Telegram prompt already ended. The new goal round has no IM owner.
      const events = [
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'user/message', seq: 1, data: { turn: 1, source: { rpcId: 'previous-telegram-prompt' } } },
        { type: 'turn/end', seq: 2, data: { turn: 1 } },
        { type: 'turn/start', seq: 3, data: { turn: 2 } },
      ];
      const request = { agent: { session: { id: sessionId, snapshotEvents: () => events } }, questions, signal: turn.signal };
      offered = Promise.withResolvers();
      const result = listeners.get('user-questions/request')(request, () => native.promise);
      void result.catch(() => {});
      return { turn, native, result, request, ...await offered.promise };
    },
    text: (text) => update({ message: { chat, from: { id: 88 }, message_id: seq, text } }),
    click: (index = 0, { actor = 88, card = 0 } = {}) => update({
      callback_query: { id: 'cb-' + seq, from: { id: actor }, message: { chat, message_id: 700 + card },
        data: sends[card].replyMarkup.inline_keyboard[index][0].callback_data },
    }),
  };
}

test('#701: a goal question reaches the bound Telegram DM and a button answers exactly once', async (t) => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].chatId, 88);
  assert.match(f.sends[0].text, /Continue\?/);
  assert.equal(f.sends[0].replyMarkup.inline_keyboard.length, 2);
  await f.click(0, { actor: 99 });
  await until(() => f.acks.length === 1);
  assert.equal(f.edits.length, 0);
  await f.click();
  assert.deepEqual(await q.result, answer);
  assert.equal(q.turn.signal.aborted, false);
  assert.equal(q.request.signal.aborted, true);
  await f.click(1);
  await until(() => f.acks.length === 3);
  assert.deepEqual(f.edits.map(({ chatId, messageId, replyMarkup }) => [chatId, messageId, replyMarkup]),
    [[88, 700, { inline_keyboard: [] }]]);
  assert.equal(f.prompts.length, 0);
});

test('#701: Web wins while the button acknowledgement is in flight', async (t) => {
  const ackGate = Promise.withResolvers();
  const f = await fixture(t, { ackGate });
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.click(1);
  await until(() => f.acks.length === 1);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  await until(() => f.edits.length === 1);
  ackGate.resolve();
  await until(() => f.sends.length === 2);
  assert.equal(f.prompts.length, 0);
  assert.equal(q.turn.signal.aborted, false);
});

test('#701: Web wins before Telegram returns the sent message id', async (t) => {
  const sendGate = Promise.withResolvers();
  const f = await fixture(t, { sendGate });
  const q = await f.ask();
  await until(() => f.sends.length === 1);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  sendGate.resolve();
  assert.equal(await q.delivery, false);
  assert.equal(f.edits.length, 1);
  assert.equal(f.sends.length, 1);
});

test('#701: a turn abort retires the card without consuming the next question', async (t) => {
  const f = await fixture(t);
  const first = await f.ask();
  assert.equal(await first.delivery, true);
  first.turn.abort();
  await assert.rejects(first.result, { code: 'ASK_ABORTED' });
  await until(() => f.edits.length === 1);
  const second = await f.ask();
  assert.equal(await second.delivery, true);
  await f.click(1);
  await f.click(0, { card: 1 });
  assert.deepEqual(await second.result, answer);
  assert.deepEqual(f.edits.map((edit) => edit.messageId), [700, 701]);
});

test('#701: a duplicate during callback ACK cannot advance the batch twice', async (t) => {
  const ackGate = Promise.withResolvers();
  const f = await fixture(t, { ackGate });
  const q = await f.ask([choice, { ...choice, id: 'more' }]);
  assert.equal(await q.delivery, true);
  q.native.reject(Object.assign(new Error('offline'), { code: 'NO_PROVIDER' }));
  await f.click();
  await until(() => f.acks.length === 1);
  await f.click(1);
  await until(() => f.acks.length === 2);
  ackGate.resolve();
  await until(() => f.sends.length === 2);
  await f.click(1, { card: 1 });
  assert.deepEqual(await q.result, { answers: [...answer.answers, { id: 'more', selected: ['No'] }] });
  assert.equal(f.edits.length, 2);
});

for (const [scenario, change] of Object.entries({
  unbind: (f) => f.state.clearSession(key),
  rebind: (f) => f.state.setSession(key, 'different-session'),
  disable: (f) => f.service.setSessionSync(botId, 'dm', false),
  delete: (f) => f.service.deleteTarget(botId, 'dm'),
  shutdown: (f) => f.runtime.stop(),
})) {
  test(`#701: ${scenario} withdraws only Telegram and retires its keyboard`, async (t) => {
    const f = await fixture(t);
    const q = await f.ask();
    assert.equal(await q.delivery, true);
    await f.state.setSession(key, sessionId);
    f.service.withdrawSessionQuestions({ botId, conversationKey: key, sessionId: 'old' });
    f.service.withdrawSessionQuestions({ channel: 'other', botId, conversationKey: key, sessionId });
    assert.equal(f.edits.length, 0);
    await change(f);
    await until(() => f.edits.length === 1);
    assert.equal(f.edits[0].signal.aborted, false);
    assert.equal(q.request.signal.aborted, false);
    if (scenario !== 'shutdown') {
      await f.click(1);
      await until(() => f.acks.length === 1);
    }
    q.native.resolve(answer);
    assert.deepEqual(await q.result, answer);
    assert.equal(f.prompts.length, 0);
  });
}

test('#701: revoked access blocks even a valid callback and keeps Web available', async (t) => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  f.policy.getSettings().direct.allowlist.users = [];
  await f.click(1);
  await until(() => f.edits.length === 1);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  assert.equal(f.prompts.length, 0);
});

test('#701: a keyboard failure falls back to an answerable text question', async (t) => {
  const f = await fixture(t, { failCard: true });
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1].text, /Continue\?/);
  assert.equal(f.sends[1].replyMarkup, undefined);
  await f.text('1');
  assert.deepEqual(await q.result, answer);
  assert.equal(f.prompts.length, 0);
});

test('#701: failed delivery preserves Web, and with no provider never hangs', async (t) => {
  const f = await fixture(t, { failCard: true, failText: true });
  const first = await f.ask();
  assert.equal(await first.delivery, false);
  first.native.resolve(answer);
  assert.deepEqual(await first.result, answer);
  const second = await f.ask();
  second.native.reject(Object.assign(new Error('offline'), { code: 'NO_PROVIDER' }));
  assert.equal(await second.delivery, false);
  await assert.rejects(second.result, { code: 'NO_PROVIDER' });
  assert.match(JSON.stringify(f.logs), /delivery-failed/);
  assert.doesNotMatch(JSON.stringify(f.logs), /Continue\?|goal-session/);
});

test('#701: a binding alone is not an opt-in, with a reason logged for each gate', async (t) => {
  const f = await fixture(t);
  await f.settings.set({ deliverModelAnswers: false, mirrorUserInput: false });
  const first = await f.ask();
  assert.equal(await first.delivery, false);
  first.native.resolve(answer);
  await first.result;
  await f.settings.set({ mirrorUserInput: true });
  await f.service.setSessionSync(botId, 'dm', false);
  const second = await f.ask();
  assert.equal(await second.delivery, false);
  second.native.resolve(answer);
  await second.result;
  assert.equal(f.sends.length, 0);
  const logs = JSON.stringify(f.logs);
  assert.match(logs, /sync-disabled/);
  assert.match(logs, /no-private-target/);
  assert.doesNotMatch(logs, /Continue\?|goal-session|direct:88/);
});

test('#701: /new switches the DM without submitting the command as a custom answer', async (t) => {
  const f = await fixture(t);
  f.policy.getSettings().direct.allowlist.users[0].canExecuteCommands = true;
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.text('/new');
  await until(() => f.edits.length === 1);
  await until(() => f.state.pendingMessages().length === 0);
  assert.equal(f.state.sessionFor(key), null);
  assert.equal(q.request.signal.aborted, false);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  assert.equal(f.prompts.length, 0);
});

test('#701: denied commands neither switch nor resolve an open question', async (t) => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.text('/new');
  await until(() => f.sends.length === 2);
  assert.equal(f.edits.length, 0);
  assert.equal(f.state.sessionFor(key), sessionId);
  await f.click();
  assert.deepEqual(await q.result, answer);
});

test('#701: an earlier IM turn finishing cannot cancel a later synced question', async (t) => {
  const f = await fixture(t);
  const previous = Promise.withResolvers();
  f.harness.ask = (...args) => { f.prompts.push(args); return previous.promise; };
  t.after(() => previous.resolve('ordinary answer'));
  await f.text('ordinary prompt');
  await until(() => f.prompts.length === 1);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  const card = f.sends.findIndex((request) => request.replyMarkup);
  previous.resolve('ordinary answer');
  await until(() => f.state.pendingMessages().length === 0);
  assert.equal(f.edits.length, 0);
  await f.click(0, { card });
  assert.deepEqual(await q.result, answer);
  assert.equal(f.prompts.length, 1);
});

test('#701: changing the destination retires the keyboard, renaming it does not', async (t) => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.service.updateTarget(botId, 'dm', { name: 'Renamed', kind: 'chat', route: { chatId: '88' } });
  assert.equal(f.edits.length, 0);
  await f.service.updateTarget(botId, 'dm', { name: 'Moved', kind: 'chat', route: { chatId: '99' } });
  assert.equal(f.edits.length, 1);
  assert.equal(f.edits[0].chatId, 88);
  assert.equal(f.sends.length, 1);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
});

test('#701: disabling both global switches while waiting prevents submission', async (t) => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.settings.set({ deliverModelAnswers: false, mirrorUserInput: false });
  await f.click(1);
  await until(() => f.edits.length === 1);
  assert.equal(q.request.signal.aborted, false);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
});

test('#701: a multi-select and a free-form reply use the same synced batch', async (t) => {
  const f = await fixture(t);
  const q = await f.ask([{ ...choice, multiSelect: true }, { id: 'note', question: 'Any notes?' }]);
  assert.equal(await q.delivery, true);
  assert.equal(f.sends[0].replyMarkup, undefined);
  await f.text('1,2');
  await until(() => f.sends.length === 2);
  assert.match(f.sends[1].text, /Any notes\?/);
  await f.text('A short answer');
  assert.deepEqual(await q.result, { answers: [
    { id: 'choice', selected: ['Yes', 'No'] },
    { id: 'note', selected: [], custom: 'A short answer' },
  ] });
  assert.equal(f.prompts.length, 0);
});
