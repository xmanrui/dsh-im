import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { directAccessPolicy } from '../access-policy-fixture.mjs';
import { createImHostPlugin } from '../../../plugin-src/host/index.mjs';
import { createDsBotClient } from '../../../plugin-src/host/ds-bot-client.mjs';
import { installDsBotNoticeSync } from '../../../plugin-src/host/ds-bot-notice-sync.mjs';
import { secretRequestFormCard } from '../../../src/channels/feishu/feishu-cards.mjs';
import { createDeliveryService } from '../../../plugin-src/host/delivery-service.mjs';
import { createDeliveryAdapter } from '../../../plugin-src/host/delivery-adapter.mjs';
import { FeishuRuntime } from '../../../src/channels/feishu/feishu-runtime.mjs';
import { MultiBotDshFeishuController } from '../../../src/channels/feishu/multi-bot-controller.mjs';

const botId = 'bot_fixture';
const text = '09:35\n*ST示例 <at id=all></at>\n收盘价 6.50';
const card = (value) => JSON.stringify({ config: { update_multi: true },
  elements: [{ tag: 'div', text: { tag: 'plain_text', content: value } }] });

async function fixture(t, { dsBot, workspaces, accessPolicy, logger, sessionSyncDisabled } = {}) {
  const bot = { id: botId, appId: 'cli_fixture', botOpenId: 'ou_bot', secretRef: 'test',
    domain: 'feishu', ownerOpenIds: ['ou_owner'] };
  const targets = {
    group: { kind: 'group', route: { chatId: 'oc_group' } },
    dm: { kind: 'user', route: { openId: 'ou_recipient' } },
  };
  const calls = [];
  const hooks = {
    verify: () => ({ openId: bot.botOpenId }),
    create: (request) => ({ code: 0, data: { message_id: `om_${calls.length}`, chat_id:
      request.params.receive_id_type === 'chat_id' ? request.data.receive_id : 'oc_private' } }),
    patch: () => ({ code: 0 }),
    reply: () => ({ code: 0 }),
  };
  class Client {
    im = { v1: { message: Object.fromEntries(['create', 'patch', 'reply'].map((method) => [method, async (request) => {
      calls.push({ method, request });
      return hooks[method](request);
    }])) } };
  }
  class EventDispatcher { register(events) { hooks.events = events; return this; } }
  class WSClient {
    constructor(options) { this.options = options; }
    async start() { this.options.onReady(); }
    getConnectionStatus() { return { state: 'connected' }; }
    close() {}
  }
  const controller = new MultiBotDshFeishuController({
    registerApp() {}, verifyApp: (options) => hooks.verify(options),
    credentials: { async resolve() { return { value: 'test-secret' }; } },
    configStore: { list: () => [bot], getBot: (id) => id === botId && structuredClone(bot) },
    createRuntime: ({ botId, config, appSecret }) => new FeishuRuntime({
      ...config, appSecret, botId, slashCommands: false, accessPolicy, logger,
      lark: { Client, EventDispatcher, WSClient, Domain: { Feishu: 'feishu' }, LoggerLevel: { info: 'info' } },
      harness: { async ensureRunning() {} }, state: { hasSeen: () => false },
    }),
  });
  await controller.initialize();
  t.after(() => controller.close());
  const adapter = createDeliveryAdapter({ channel: 'feishu', coreController: controller, dsBot,
    stateFor: async () => ({ async clearSession() {} }), workspaces: { ...workspaces, has: (id) => id === botId,
      deliveryTargetFor: (_botId, targetId) => targets[targetId] && { targetId, ...targets[targetId] } } });
  async function mount() {
    const service = createDeliveryService({ dsBot, sessionSyncDisabled });
    const unregister = service.registerAdapter(adapter);
    let api;
    await createImHostPlugin({ createDeliveryService: () => service }).apply({
      provide(key, value) { if (key === 'dshIm') api = value; },
      inject() {}, // Register the Host service without activating real channels.
    });
    return { api, unregister, service };
  }
  return { ...(await mount()), mount, hooks, calls, targets, bot };
}

for (const targetId of ['dm', 'group']) {
  test(`same-Host ${targetId} creates one literal card, remount updates its exact message`, async (t) => {
    const fx = await fixture(t);
    assert.equal(fx.api.cardVersion, 1);
    const { targetKey } = await fx.api.describeCardTarget(botId, targetId);
    assert.match(targetKey, /^[0-9a-f]{64}$/);
    const result = await fx.api.deliverCard(botId, targetId, text, { targetKey });
    assert.equal(result.sent, true);
    assert.deepEqual(result.receipt, { version: 1, messageId: 'om_1', targetKey, proof: result.receipt.proof });
    assert.match(result.receipt.proof, /^[0-9a-f]{64}$/);
    const { uuid } = fx.calls[0].request.data;
    assert.match(uuid, /^[a-f0-9-]{36}$/);
    const group = targetId === 'group';
    assert.deepEqual(fx.calls, [{ method: 'create', request: { params: { receive_id_type: group ? 'chat_id' : 'open_id' },
      data: { receive_id: group ? 'oc_group' : 'ou_recipient', content: card(text), msg_type: 'interactive', uuid } } }]);
    fx.unregister();
    const { api } = await fx.mount();
    const updated = `${text}\n收盘价 6.51`;
    assert.deepEqual(await api.deliverCard(botId, targetId, updated, { targetKey, receipt: result.receipt }), result);
    assert.deepEqual(fx.calls.slice(1), [{ method: 'patch', request: { path: { message_id: 'om_1' }, data: { content: card(updated) } } }]);
  });
}

test('tampered receipts, copied bindings and raw message IDs cannot patch or create', async (t) => {
  const fx = await fixture(t);
  const { targetKey } = await fx.api.describeCardTarget(botId, 'dm');
  const group = await fx.api.describeCardTarget(botId, 'group');
  const { receipt } = await fx.api.deliverCard(botId, 'dm', text, { targetKey });
  for (const bad of [null, { ...receipt, messageId: 'om_victim' }, { ...receipt, proof: '0'.repeat(64) },
    { version: 1, messageId: receipt.messageId, conversationId: 'oc_group' },
    { ...receipt, targetKey: group.targetKey }, { messageId: 'om_victim' }, { ...receipt, kind: 'group' }]) {
    await assert.rejects(fx.api.deliverCard(botId, 'dm', text, { targetKey, receipt: bad }), { code: 'invalid-card-receipt', dispatched: false });
  }
  await assert.rejects(fx.api.deliverCard(botId, 'dm', text, { targetKey, messageId: 'om_victim' }), { code: 'bad-request', dispatched: false });
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, { ...group, receipt: { ...receipt, ...group } }), { code: 'invalid-card-receipt', dispatched: false });
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, { targetKey, receipt }), { code: 'target-changed', dispatched: false });
  const pending = fx.api.deliverCard(botId, 'dm', text, { targetKey, receipt });
  receipt.messageId = 'om_victim';
  await pending;
  assert.deepEqual(fx.calls.map(({ method, request }) => [method, request.path?.message_id]), [['create', undefined], ['patch', 'om_1']]);
});

test('retarget, account replacement and deletion during verification fail before SDK writes', async (t) => {
  const fx = await fixture(t);
  const { targetKey } = await fx.api.describeCardTarget(botId, 'dm');
  const { receipt } = await fx.api.deliverCard(botId, 'dm', text, { targetKey });
  fx.hooks.verify = () => { fx.targets.dm.route.openId = 'ou_changed'; return { openId: fx.bot.botOpenId }; };
  await assert.rejects(fx.api.deliverCard(botId, 'dm', text, { targetKey, receipt }), { code: 'target-changed', dispatched: false });
  const moved = await fx.api.describeCardTarget(botId, 'dm');
  assert.notEqual(moved.targetKey, targetKey);
  fx.hooks.verify = () => ({ openId: 'ou_changed_account' });
  await assert.rejects(fx.api.deliverCard(botId, 'dm', text, moved), { code: 'account-changed', dispatched: false });
  fx.hooks.verify = () => { delete fx.targets.dm; return { openId: fx.bot.botOpenId }; };
  await assert.rejects(fx.api.deliverCard(botId, 'dm', text, moved), { code: 'unknown-target', dispatched: false });
  assert.equal(fx.calls.length, 1);
});

test('aborted verification or provider removal before dispatch leaves zero writes', async (t) => {
  const fx = await fixture(t);
  const bound = await fx.api.describeCardTarget(botId, 'group');
  const abort = new AbortController();
  fx.hooks.verify = ({ signal }) => { abort.abort(); assert.equal(signal.aborted, true); return { openId: fx.bot.botOpenId }; };
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, { ...bound, signal: abort.signal }), { code: 'cancelled', dispatched: false });
  await assert.rejects(fx.api.describeCardTarget(botId, 'group', { signal: abort.signal }), { code: 'cancelled', dispatched: false });
  fx.hooks.verify = () => { fx.unregister(); return { openId: fx.bot.botOpenId }; };
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, bound), { code: 'provider-unavailable', dispatched: false });
  assert.equal(fx.calls.length, 0);
});

test('unconfirmed sends and rejected patches never issue another write', async (t) => {
  const fx = await fixture(t);
  const bound = await fx.api.describeCardTarget(botId, 'group');
  const { receipt } = await fx.api.deliverCard(botId, 'group', text, bound);
  fx.hooks.patch = () => ({ code: 230001, msg: 'private detail' });
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, { ...bound, receipt }), { code: 'target-rejected', dispatched: true, message: 'target-rejected' });
  for (const response of [{ code: 0 }, {}, { code: 0, data: { message_id: 'om_victim', chat_id: 'oc_wrong' } }]) {
    fx.hooks.create = () => response;
    await assert.rejects(fx.api.deliverCard(botId, 'group', text, bound), { code: 'send-result-unknown', dispatched: true });
  }
  const abort = new AbortController();
  fx.hooks.patch = () => { abort.abort(); return new Promise(() => {}); };
  await assert.rejects(fx.api.deliverCard(botId, 'group', text, { ...bound, receipt, signal: abort.signal }), { code: 'send-result-unknown', dispatched: true });
  assert.deepEqual(fx.calls.map(({ method }) => method), ['create', 'patch', 'create', 'create', 'create', 'patch']);
});

test('public card delivery always renders caller-supplied form JSON as literal text', async (t) => {
  const fx = await fixture(t);
  const options = await fx.api.describeCardTarget(botId, 'dm');
  const json = secretRequestFormCard({ requestId: 'r1', name: 'TOKEN' });
  assert.equal(fx.api.deliverSecretCard, undefined);
  await assert.rejects(fx.api.deliverCard(botId, 'dm', json, { ...options, secret: {} }), { code: 'bad-request' });
  await fx.api.deliverCard(botId, 'dm', json, options);
  assert.equal(fx.calls[0].request.data.content, card(json));
});

async function secretFixture(t, { saved = ['dm'], permitted = true, requestFields = {} } = {}) {
  const conversationKey = 'p2p:ou_recipient';
  const binding = { botId, conversationKey, dsBotId: 'ds-one' };
  const request = { id: 'r1', name: 'TOKEN', status: 'pending', purpose: '<at id=all></at> publish',
    sessionId: 'session-one', kind: 'fill', ...requestFields };
  const state = {
    bots: [{ id: 'ds-one', sessionId: 'session-one', name: 'Chief' }],
    secretRequests: { 'ds-one': [request] },
  };
  const writes = [];
  const warnings = [];
  const controls = {
    bindings: [binding],
    disabled: false,
    read: () => state,
    save: () => ({ ok: true, value: { status: 'saved' } }),
  };
  const dsBot = createDsBotClient({ connection: { createSharedFetchHandler: () => ({
    fetch: async (input) => {
      const { endpoint, payload } = await input.json();
      if (endpoint === 'state') return Response.json({ ok: true, value: await controls.read() });
      assert.equal(endpoint, 'secret-set');
      writes.push(payload);
      return Response.json(controls.save(payload));
    },
  }) } });
  const logger = { info() {}, warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args) };
  const accessPolicy = directAccessPolicy({ privilegedIds: permitted ? ['ou_recipient', 'ou_other'] : ['ou_other'] });
  const fx = await fixture(t, {
    dsBot, logger, accessPolicy, sessionSyncDisabled: () => controls.disabled,
    workspaces: {
      listDsBotBindings: () => controls.bindings,
      dsBotBindingFor: () => controls.bindings[0],
      setDsBotBinding: () => { controls.bindings = []; },
      listSessionSyncTargets: () => saved.map((targetId) => typeof targetId === 'string'
        ? { botId, conversationKey, targetId } : targetId),
    },
  });
  const sync = installDsBotNoticeSync({ on: () => () => {} }, fx.service, {
    logger, channelCards: { feishu: secretRequestFormCard },
  });
  t.after(sync.close);
  await sync.ready;
  assert.equal(fx.calls.length, 1, JSON.stringify(warnings));
  const sent = fx.calls[0].request.data;
  const body = JSON.parse(sent.content);
  const form = body.body?.elements.find((entry) => entry.tag === 'form');
  const action = form?.elements.find((entry) => entry.tag === 'button').behaviors[0].value;
  let event = 0;
  const click = ({
    operator = { open_id: 'ou_recipient' }, chat = 'oc_private', message = 'om_1',
    value = ' private-input ', eventId = String(++event), fields,
  } = {}) => {
    fx.hooks.events['card.action.trigger']({
      header: { event_id: eventId }, operator, context: { open_message_id: message, open_chat_id: chat },
      action: { value: { ...action, ...fields }, form_value: { secret_value: value } },
    });
    // The SDK handler schedules the callback without awaiting it.
    return setImmediate();
  };
  return { ...fx, controls, state, binding, request, writes, warnings, sync, sent, body, form, action, click, accessPolicy };
}

test('only the original Feishu DM, actor and request can submit once, with no secret echo', async (t) => {
  const fx = await secretFixture(t);
  assert.equal(fx.sent.msg_type, 'interactive');
  assert.equal(fx.sent.receive_id, 'ou_recipient');
  assert.equal(fx.form.elements[0].input_type, 'password');
  assert.equal(fx.body.body.elements[1].text.tag, 'plain_text');
  assert.deepEqual(fx.action, { action: 'secret_submit', requestId: 'r1' });
  await fx.click({ operator: { open_id: 'ou_other' } });
  await fx.click({ operator: { user_id: 'ou_recipient' } });
  await fx.click({ message: 'om_other' });
  await fx.click({ chat: 'oc_other' });
  await fx.click({ fields: { requestId: 'other' } });
  await fx.click({ fields: { action: 'new' } });
  assert.deepEqual(fx.writes, []);
  assert.equal(fx.calls.length, 1);
  await Promise.all([fx.click({ operator: { operator_id: { open_id: 'ou_recipient' } } }), fx.click()]);
  await fx.click();
  assert.deepEqual(fx.writes, [{ requestId: 'r1', value: ' private-input ', scope: 'bot' }]);
  assert.deepEqual(fx.calls.map((call) => call.method), ['create', 'patch']);
  assert.equal(fx.calls[1].request.path.message_id, 'om_1');
  assert.match(fx.calls[1].request.data.content, /TOKEN.*已提交/);
  assert.doesNotMatch(fx.calls[1].request.data.content, /secret_value/);
  assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /private-input/);
});

test('a DS Bot vault save returns scoped metadata without status and updates the original form', async (t) => {
  const fx = await secretFixture(t);
  const metadata = { name: 'TOKEN', purpose: fx.request.purpose, scope: ['ds-one'], requestedBy: 'ds-one',
    createdAt: 123, updatedAt: 123 };
  fx.controls.save = () => {
    fx.request.status = 'saved';
    return { ok: true, value: metadata };
  };
  assert.match(fx.sent.content, /仅供发起请求的 Bot 使用/);
  await fx.click();
  await fx.click();
  assert.deepEqual(fx.writes, [{ requestId: 'r1', value: ' private-input ', scope: 'bot' }]);
  assert.deepEqual(fx.calls.map((entry) => entry.method), ['create', 'patch']);
  assert.match(fx.calls[1].request.data.content, /TOKEN.*已提交/);
  assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /private-input|requestedBy/);
});

test('unrelated vault metadata cannot confirm a save', async (t) => {
  const fx = await secretFixture(t);
  for (const change of [{ name: 'OTHER' }, { scope: 'all' }, { scope: ['ds-one', 'ds-two'] },
    { requestedBy: 'ds-two' }, { status: 'unknown' }]) {
    fx.controls.save = () => ({ ok: true, value: { name: 'TOKEN', requestedBy: 'ds-one', scope: ['ds-one'], ...change } });
    await fx.click();
    assert.equal(fx.calls.at(-1).method, 'reply');
    assert.match(fx.calls.at(-1).request.data.content, /重试/);
  }
  assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /private-input|已提交/);
});

for (const delivery of ['ref', 'file']) {
  test('a ' + delivery + ' request keeps its own delivery mode and requires an explicit result', async (t) => {
    const fx = await secretFixture(t, { requestFields: { delivery } });
    assert.doesNotMatch(fx.sent.content, /仅供发起请求的 Bot 使用/);
    fx.controls.save = () => ({ ok: true, value: { name: 'TOKEN', requestedBy: 'ds-one', scope: ['ds-one'] } });
    await fx.click();
    assert.match(fx.calls.at(-1).request.data.content, /重试/);
    fx.controls.save = () => ({ ok: true, value: { name: 'TOKEN', delivery, status: 'saved' } });
    await fx.click();
    assert.deepEqual(fx.writes.at(-1), { requestId: 'r1', value: ' private-input ' });
    assert.match(fx.calls.at(-1).request.data.content, /已提交/);
  });
}

test('an existing key only prompts for permission in DSH, without offering a form', async (t) => {
  const fx = await secretFixture(t, { requestFields: { kind: 'allow' } });
  await fx.sync.refresh();
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.sent.msg_type, 'text');
  assert.match(fx.sent.content, /授权.*TOKEN/);
  assert.doesNotMatch(fx.sent.content, /secret_submit|需要填写密钥/);
  assert.deepEqual(fx.writes, []);
});

test('a change from fill to allow retires the existing form and announces the permission request once', async (t) => {
  const fx = await secretFixture(t);
  fx.request.kind = 'allow';
  await fx.sync.refresh();
  await fx.sync.refresh();
  assert.equal(fx.calls.length, 2);
  assert.match(fx.calls[1].request.data.content, /授权.*TOKEN/);
  await fx.click();
  assert.deepEqual(fx.writes, []);
  assert.equal(fx.calls.length, 2);
});

test('invalid input and transient errors leave the original form available for an explicit retry', async (t) => {
  const fx = await secretFixture(t);
  await fx.click({ value: ' ' });
  assert.deepEqual(fx.writes, []);
  const save = fx.controls.save;
  fx.controls.save = ({ value }) => { throw new Error(value); };
  await fx.click({ eventId: 'retry' });
  await fx.click({ eventId: 'retry' });
  assert.equal(fx.writes.length, 1);
  assert.deepEqual(fx.calls.map((call) => call.method), ['create', 'reply', 'reply']);
  assert.match(fx.calls[2].request.data.content, /重试/);
  fx.controls.save = save;
  await fx.click({ value: 'next-input' });
  assert.deepEqual(fx.writes[1], { requestId: 'r1', value: 'next-input', scope: 'bot' });
  assert.equal(fx.calls[3].method, 'patch');
  assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /private-input|next-input/);
});

for (const [reason, change] of [
  ['answered elsewhere', (fx) => { fx.request.status = 'saved'; }],
  ['room request', (fx) => { fx.request.roomId = 'room-1'; }],
  ['changed session', (fx) => { fx.state.bots[0].sessionId = 'next'; }],
  ['a request from another session', (fx) => { fx.request.sessionId = 'previous'; }],
  ['a request for access to an existing key', (fx) => { fx.request.kind = 'allow'; }],
  ['a change of delivery mode', (fx) => { fx.request.delivery = 'file'; }],
  ['changed request', (fx) => { fx.request.name = 'OTHER'; }],
  ['changed destination', (fx) => { fx.targets.dm.route.openId = 'ou_other'; }],
  ['disabled sync', (fx) => { fx.controls.disabled = true; }],
  ['revoked permission', (fx) => { fx.accessPolicy.isPrivileged = () => false; }],
  ['removed provider', (fx) => { fx.unregister(); }],
  ['closed sync', (fx) => { fx.sync.close(); }],
]) {
  test('Feishu secret submission is blocked after ' + reason, async (t) => {
    const fx = await secretFixture(t);
    assert.ok(fx.form);
    change(fx);
    await fx.click();
    assert.deepEqual(fx.writes, []);
    assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /已提交|private-input/);
  });
}

test('unbind during a state read invalidates the form permanently, even after rebinding', async (t) => {
  const fx = await secretFixture(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  fx.controls.read = () => { started.resolve(); return pending.promise; };
  const click = fx.click();
  await started.promise;
  assert.equal(await fx.service.unbindDsBot(botId, fx.binding.conversationKey), true);
  fx.controls.bindings = [fx.binding];
  pending.resolve(fx.state);
  await click;
  await fx.click();
  assert.deepEqual(fx.writes, []);
  assert.equal(fx.calls.length, 1);
});

test('settling a request during refresh retires its original form even if the id later reappears', async (t) => {
  const fx = await secretFixture(t);
  fx.request.status = 'saved';
  await fx.sync.refresh();
  fx.request.status = 'pending';
  await fx.sync.refresh();
  await fx.click();
  assert.deepEqual(fx.writes, []);
  await fx.click({ message: 'om_2' });
  assert.equal(fx.writes.length, 1);
});

test('a DS Bot status outage does not invalidate or duplicate an existing form', async (t) => {
  const fx = await secretFixture(t);
  fx.controls.read = () => { throw new Error('offline'); };
  await fx.sync.refresh();
  fx.controls.read = () => fx.state;
  await fx.sync.refresh();
  assert.equal(fx.calls.length, 1);
  await fx.click();
  assert.equal(fx.writes.length, 1);
});

test('revoking access during the final state check prevents a write', async (t) => {
  const fx = await secretFixture(t);
  fx.controls.read = () => {
    fx.accessPolicy.isPrivileged = () => false;
    return fx.state;
  };
  await fx.click();
  assert.deepEqual(fx.writes, []);
});

test('competing private forms share a submission lock and a success invalidates both copies', async (t) => {
  const saved = ['dm'];
  const fx = await secretFixture(t, { saved });
  const conversationKey = 'p2p:ou_other';
  fx.controls.bindings.push({ ...fx.binding, conversationKey });
  fx.targets.other = { kind: 'user', route: { openId: 'ou_other' } };
  saved.push({ botId, conversationKey, targetId: 'other' });
  await fx.sync.refresh();
  assert.equal(fx.calls[1].request.data.receive_id, 'ou_other');
  const other = { operator: { open_id: 'ou_other' }, message: 'om_2', value: 'second-input' };
  const pending = Promise.withResolvers();
  fx.controls.read = () => pending.promise;
  await Promise.all([fx.click(), fx.click(other)]);
  assert.equal(fx.writes.length, 0);
  pending.resolve(fx.state);
  await setImmediate();
  // The fake server still lists the request as pending.
  await fx.click(other);
  assert.deepEqual(fx.writes, [{ requestId: 'r1', value: ' private-input ', scope: 'bot' }]);
  assert.doesNotMatch(JSON.stringify([fx.calls, fx.warnings]), /private-input|second-input/);
});

for (const [reason, options] of [
  ['missing saved target', { saved: [] }],
  ['ambiguous saved targets', { saved: ['dm', 'dm'] }],
  ['mismatched saved route', { saved: ['group'] }],
  ['insufficient permission', { permitted: false }],
]) {
  test('Feishu sends only a plain notice for ' + reason, async (t) => {
    const fx = await secretFixture(t, options);
    assert.equal(fx.sent.msg_type, 'text');
    assert.equal(fx.sent.receive_id, 'ou_recipient');
    assert.match(fx.sent.content, /TOKEN/);
    assert.equal(fx.form, undefined);
    await fx.click({ fields: { action: 'secret_submit', requestId: 'r1' } });
    assert.deepEqual(fx.writes, []);
  });
}
