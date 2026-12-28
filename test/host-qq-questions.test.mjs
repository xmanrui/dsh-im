import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBindingAnnouncer } from '../plugin-src/host/channels/shared/binding-events.mjs';
import { createDeliveryAdapter } from '../plugin-src/host/delivery-adapter.mjs';
import { DeliveryService } from '../plugin-src/host/delivery-service.mjs';
import { harnessConnection } from '../plugin-src/host/harness-connection.mjs';
import { QqHarnessClient } from '../src/channels/qq/harness-client.mjs';
import { QqController } from '../src/channels/qq/qq-controller.mjs';
import { QqRuntime } from '../src/channels/qq/qq-runtime.mjs';
import { QqHarnessBridge } from '../src/channels/qq/qq-bridge.mjs';
import { QqStateStore } from '../src/channels/qq/state-store.mjs';
import { BotWorkspaceStore } from '../src/channels/shared/bot-workspace-store.mjs';
import { directAccessPolicy } from './channels/access-policy-fixture.mjs';

const sessionId = 'qq-session';
const botId = 'qq_test';
const key = 'c2c:owner';
const choice = { id: 'action', question: '如何处理？', options: [{ label: '静态盘点' }, { label: '继续' }] };
const answer = { answers: [{ id: 'action', selected: ['静态盘点'] }] };

// Exercise the real Host question listener, delivery opt-ins, QQ controller,
// runtime and durable store. Replace the provider socket, model and Web answerer.
async function fixture(t, { failSend, sendGate, disabled = false, canExecuteCommands = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qq-questions-'));
  if (failSend) {
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = dir;
    t.after(() => {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    });
  }
  const state = await new QqStateStore(join(dir, 'state.json')).load();
  await state.setSession(key, sessionId);
  const workspaces = await new BotWorkspaceStore(join(dir, 'workspaces.json'), { defaultWorkspace: dir }).load();
  await workspaces.ensure(botId);
  const listeners = new Map(), sent = [], prompts = [], logs = [];
  const logger = { warn: (...args) => logs.push(args), info() {}, error: (...args) => logs.push(args) };
  const service = new DeliveryService({ logger, sessionSyncDisabled: () => disabled });
  createBindingAnnouncer({ channel: 'qq', emit(name, binding) {
    if (name === 'dsh-im/session-unbind') service.withdrawSessionQuestions(binding);
  } }).wrap(botId, state);
  const ctx = {
    root: {}, typertGateway: { invoke() {}, stream() {} },
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
  };
  const connection = harnessConnection(ctx, { deliveryService: service });
  const harness = new QqHarnessClient({ ...connection, workspace: dir, autostart: false, interactionReconnectDelayMs: 5 });
  harness.ensureRunning = async () => {};
  harness.sessionExists = async () => true;
  harness.ask = async (_session, text) => { prompts.push(text); return '普通回答'; };
  harness.createSession = async () => 'new-session';
  const policy = directAccessPolicy({ users: [{ id: 'owner', canExecuteCommands }] });
  const bot = Object.assign(new EventEmitter(), {
    appId: '123', use() {}, stop() {},
    async start(signal) {
      queueMicrotask(() => this.emit('ready', {}));
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    async sendText(target, text) {
      sent.push({ target, text });
      if (text.includes('如何处理')) {
        await sendGate?.promise;
        if (failSend) throw Object.assign(Error('platform refused delivery'), { httpStatus: 403 });
      }
    },
  });
  const config = { botId, appId: '123', ownerUserOpenid: '*', secretRef: 'test' };
  const runtime = new QqRuntime({
    config, appSecret: 'fake', harness, state, accessPolicy: policy, logger,
    createBot: () => bot, typingMiddleware: () => () => {},
  });
  const coreController = new QqController({
    qrAuth: { start() {} }, credentials: { resolve: async () => ({ value: 'fake' }), set() {}, unset() {} },
    configStore: { get: () => config, list: () => [config], save() {}, remove() {} },
    createRuntime: async () => runtime, logger,
  });
  t.after(async () => {
    sendGate?.resolve();
    await coreController.close();
    connection.apiProxy.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await coreController.initialize();
  assert.equal(runtime.status.ready, true);
  service.registerAdapter(createDeliveryAdapter({ channel: 'qq', workspaces, coreController, stateFor: async () => state }));
  await service.createTarget(botId, { targetId: 'dm', kind: 'user', route: { userOpenId: 'owner' } });
  await service.setSessionSync(botId, 'dm', true);
  const accept = t.mock.method(QqHarnessBridge.prototype, 'accept');
  const offer = service.presentSessionSyncQuestion.bind(service);
  let offered;
  service.presentSessionSyncQuestion = (...args) => {
    const delivery = offer(...args);
    offered?.resolve({ delivery });
    return delivery;
  };
  return {
    sent, prompts, state, logs, policy, service, runtime, harness, listeners, api: connection.apiProxy,
    setDisabled(value) { disabled = value; },
    async ask(questions = [choice], { goal = false } = {}) {
      const native = Promise.withResolvers(), turn = new AbortController();
      const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }];
      if (!goal) events.push({ type: 'user/message', seq: 1, data: { turn: 1, source: { rpcId: 'desktop' } } });
      const request = {
        agent: { session: { id: sessionId, snapshotEvents: () => events } }, questions, signal: turn.signal,
      };
      offered = Promise.withResolvers();
      const result = listeners.get('user-questions/request')(request, () => native.promise);
      void result.catch(() => {});
      return { native, turn, request, result, ...await offered.promise };
    },
    send(content, senderId = 'owner') {
      const messageId = 'm' + accept.mock.callCount();
      bot.emit('message', {}, {
        kind: 'c2c', senderId, senderIsBot: false, rawEventType: 'C2C_MESSAGE_CREATE',
        content, messageId, replyTarget: { scope: 'c2c', targetId: senderId, msgId: messageId },
      });
      return accept.mock.calls.at(-1).result;
    },
  };
}

// Exercise the live ask -> Host -> mux -> QQ path without desktop sync as a fallback.
async function qqTurn(t) {
  const f = await fixture(t, { disabled: true });
  const events = [], session = { id: sessionId, snapshotEvents: () => events };
  const started = Promise.withResolvers();
  const append = (type, data) => {
    const event = { type, seq: events.length, data: { turn: 1, ...data } };
    events.push(event);
    f.listeners.get('session/event')(session, event);
  };
  delete f.harness.ask;
  f.harness.rpc = async (method, payload, timeout, options) => {
    if (method === 'workspace.list') return { archivedSessionIds: [] };
    if (method === 'session.history') return { events: events.map(event => ({ event })) };
    assert.equal(method, 'session.prompt');
    append('turn/start');
    append('user/message', { source: { rpcId: options.rpcId } });
    started.resolve();
    return { accepted: true };
  };
  let stream, beforeOpen;
  const { mux } = f.api.events;
  f.api.events = { mux(...args) {
    // Run in the gap after the old subscription has gone and before
    // the Host takes its pending-question snapshot for the new one.
    beforeOpen?.();
    beforeOpen = null;
    stream = mux(...args);
    return stream;
  } };
  const task = f.send('开始');
  await Promise.race([started.promise, task.then(() => assert.fail('prompt did not start'))]);
  await new Promise(setImmediate);
  return {
    ...f,
    async reconnect(duringGap, failures = 0) {
      const resumed = Promise.withResolvers();
      beforeOpen = () => {
        duringGap?.();
        duringGap = null;
        if (failures-- > 0) throw new Error('simulated disconnect');
        setImmediate(resumed.resolve);
      };
      stream.close();
      await resumed.promise;
    },
    question(text = choice.question) {
      const web = Promise.withResolvers();
      const result = f.listeners.get('user-questions/request')({
        agent: { session }, questions: [{ ...choice, question: text }],
      }, () => web.promise);
      void result.catch(() => {});
      return { web, result };
    },
    async finish() {
      append('assistant/message', { message: { content: [{ type: 'text', text: '完成' }] } });
      append('turn/end', { reason: { kind: 'completed' } });
      await task;
    },
  };
}

test('#755: a question raised during a QQ mux outage is replayed exactly once to the owning turn', { timeout: 5000 }, async t => {
  const f = await qqTurn(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const journal = t.mock.method(console, 'info', () => {});
  let q;
  await f.reconnect(() => { q = f.question(); }, 16);
  assert.equal(warnings.mock.calls.filter(c => c.arguments.includes('simulated disconnect')).length, 16);
  assert.equal(f.sent.filter(m => m.text.includes('如何处理')).length, 1);
  await f.reconnect();
  assert.equal(f.sent.filter(m => m.text.includes('如何处理')).length, 1);
  await f.send('1');
  assert.deepEqual(await q.result, answer);
  const log = journal.mock.calls.map(c => c.arguments.join(' ')).join('\n');
  assert.match(log, /question waiting for reconnect.*\n.*stream reconnected.*\n.*question frame/);
  assert.doesNotMatch(log, /如何处理|静态盘点/);
  await f.finish();
});

test('#755: a Web answer missed by the QQ mux cannot block the next question', { timeout: 5000 }, async t => {
  const f = await qqTurn(t);
  const first = f.question('旧问题');
  await new Promise(setImmediate);
  assert.match(f.sent.at(-1).text, /旧问题/);
  let next;
  const reconnect = f.reconnect(() => { next = f.question('新问题'); });
  first.web.resolve(answer);
  await first.result;
  await reconnect;
  assert.match(f.sent.at(-1).text, /新问题/);
  await f.send('1');
  assert.deepEqual(await next.result, answer);
  await f.finish();
});

test('#755: Web can answer while the replay is buffered behind the ownership check', { timeout: 5000 }, async t => {
  const f = await qqTurn(t);
  const release = Promise.withResolvers();
  const rpc = f.harness.rpc;
  let q;
  await f.reconnect(() => {
    q = f.question();
    f.harness.rpc = async (...args) => {
      if (args[0] === 'session.history') await release.promise;
      return rpc(...args);
    };
  });
  q.web.resolve(answer);
  assert.deepEqual(await q.result, answer);
  release.resolve();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 0);
  await f.finish();
});

test('#718: a synced desktop question accepts the QQ label without a new prompt', async t => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  assert.deepEqual(f.sent[0].target, { scope: 'c2c', targetId: 'owner' });
  assert.match(f.sent[0].text, /如何处理/);
  await f.send('2', 'stranger');
  await f.send('/approval abcdef123456abcdef123456 同意');
  assert.match(f.sent.at(-1).text, /审批已处理/);
  await f.send('/status');
  assert.match(f.sent.at(-1).text, /等待.*回答/);
  await f.send('/compact');
  assert.match(f.sent.at(-1).text, /等待|运行/);
  await f.send('静态盘点');
  assert.deepEqual(await q.result, answer);
  assert.equal(q.turn.signal.aborted, false);
  assert.equal(q.request.signal.aborted, true);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.state.pendingMessages(), []);
  await f.send('下一条');
  assert.deepEqual(f.prompts, ['下一条']);
});

test('#718: a goal can ask several questions, including multi-select and free text', async t => {
  const f = await fixture(t);
  const q = await f.ask([{ ...choice, multiSelect: true }, { id: 'note', question: '备注？' }], { goal: true });
  assert.equal(await q.delivery, true);
  await f.send('1，2');
  assert.match(f.sent.at(-1).text, /备注/);
  assert.equal(f.sent.at(-1).target.msgId, 'm0');
  await f.send('仅本次');
  assert.deepEqual(await q.result, { answers: [
    { id: 'action', selected: ['静态盘点', '继续'] }, { id: 'note', selected: [], custom: '仅本次' },
  ] });
  assert.deepEqual(f.prompts, []);
});

for (const failure of ['disabled', 'failSend', 'noTarget', 'ambiguous']) {
  test('#718: ' + failure + ' leaves Web in charge and does not enqueue an attempted answer', async t => {
    const f = await fixture(t, { [failure]: true });
    if (failure === 'noTarget') await f.service.setSessionSync(botId, 'dm', false);
    if (failure === 'ambiguous') {
      await f.state.setSession('c2c:another', sessionId);
      await f.service.createTarget(botId, { targetId: 'dm2', kind: 'user', route: { userOpenId: 'another' } });
      await f.service.setSessionSync(botId, 'dm2', true);
    }
    const q = await f.ask();
    assert.equal(await q.delivery, false);
    if (failure !== 'failSend') assert.doesNotMatch(JSON.stringify(f.sent), /如何处理/);
    await f.send('静态盘点');
    assert.match(f.sent.at(-1).text, /桌面端/);
    assert.deepEqual(f.prompts, []);
    assert.deepEqual(f.state.pendingMessages(), []);
    assert.doesNotMatch(JSON.stringify(f.logs), /如何处理|静态盘点/);
    q.native.resolve(answer);
    assert.deepEqual(await q.result, answer);
    await f.send('下一条');
    assert.deepEqual(f.prompts, ['下一条']);
  });
}

for (const [scenario, change] of Object.entries({
  unbind: f => f.state.clearSession(key),
  rebind: f => f.state.setSession(key, 'another-session'),
  disable: f => f.service.setSessionSync(botId, 'dm', false),
  globalOff: f => f.setDisabled(true),
  shutdown: f => f.runtime.stop(),
  revoke: f => { f.policy.getSettings().direct.allowlist.users = []; },
})) {
  test('#718: ' + scenario + ' prevents submission and leaves Web available', async t => {
    const f = await fixture(t);
    const q = await f.ask();
    assert.equal(await q.delivery, true);
    await change(f);
    if (scenario !== 'shutdown') await f.send('2');
    assert.equal(q.request.signal.aborted, false);
    q.native.resolve(answer);
    assert.deepEqual(await q.result, answer);
    if (['unbind', 'rebind'].includes(scenario)) assert.deepEqual(f.prompts, ['2']);
    else assert.deepEqual(f.prompts, []);
  });
}

test('#718: Web wins while the QQ answer is being recorded', async t => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  const recording = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(f.state, 'markSeen', async () => { recording.resolve(); await release.promise; });
  const incoming = f.send('2');
  await recording.promise;
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  release.resolve();
  await incoming;
  assert.deepEqual(f.prompts, []);
  assert.match(f.sent.at(-1).text, /已.*处理|已.*回答|已.*结束/);
});

test('#718: /new changes only the QQ binding and never answers the old question', async t => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.send('/new 新的任务');
  assert.equal(f.state.sessionFor(key), 'new-session');
  assert.equal(q.request.signal.aborted, false);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  assert.deepEqual(f.prompts, []);
});

test('#718: a user without command permission can answer but cannot run a titled /new', async t => {
  const f = await fixture(t, { canExecuteCommands: false });
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  await f.send('/new another');
  assert.match(f.sent.at(-1).text, /没有执行命令/);
  assert.equal(f.state.sessionFor(key), sessionId);
  await f.send('1');
  assert.deepEqual(await q.result, answer);
});

test('#718: an earlier QQ ask settling cannot cancel a synced follow-up question', async t => {
  const f = await fixture(t);
  const previous = Promise.withResolvers(), started = Promise.withResolvers();
  f.harness.ask = () => { started.resolve(); return previous.promise; };
  t.after(() => previous.resolve('done'));
  const task = f.send('开始');
  await started.promise;
  const q = await f.ask([choice], { goal: true });
  previous.resolve('done');
  await task;
  assert.equal(await q.delivery, true);
  await f.send('1');
  assert.deepEqual(await q.result, answer);
});

test('#718: commands remain responsive during an ordinary QQ question and a blocked ask', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers(), answered = Promise.withResolvers();
  const operations = [];
  t.after(() => { answered.resolve(); release.resolve(); });
  f.harness.workspaceSession = id => ({
    sessionExists: async () => true,
    ask: async (text, options) => {
      f.prompts.push(text);
      await options.onInteraction({
        kind: 'question', interactionId: 'my-ask', rpcId: 'my-ask', sessionId: id,
        payload: { questions: [choice] },
        respond: async result => { operations.push(result.value?.answer); answered.resolve(); },
      });
      started.resolve();
      await answered.promise;
      await release.promise;
      return 'done';
    },
    executeCommand: async () => { operations.push('compact'); return { kind: 'success' }; },
    stopActiveTurn: async ({ key: route }) => { operations.push(['stop', route]); release.resolve(); return true; },
  });
  const task = f.send('开始');
  await started.promise;
  for (const [command, pattern] of [
    ['/status', /等待.*回答/], ['/help', /\/help/], ['/compact', /运行/],
    ['/new 新任务', /运行/], ['/session', /运行/], ['/ls', /运行/],
  ]) {
    await f.send(command);
    assert.match(f.sent.at(-1).text, pattern);
  }
  assert.deepEqual(operations, []);
  assert.equal(f.state.sessionFor(key), sessionId);
  await f.send('静态盘点');
  assert.deepEqual(operations, [answer]);
  await f.send('/compact');
  await f.send('/new');
  await f.send('/status');
  assert.match(f.sent.at(-1).text, /处理中/);
  assert.deepEqual(f.state.pendingMessages().map(e => [e.text, e.submitted]), [['开始', true]]);
  await f.send('/stop');
  await task;
  assert.deepEqual(operations, [answer, ['stop', key]]);
  assert.deepEqual(f.prompts, ['开始']);
  assert.deepEqual(f.state.pendingMessages(), []);
  await f.send('/status');
  assert.match(f.sent.at(-1).text, /连接正常/);
});

test('#718: a new Session is bound before the immediately following prompt', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  f.harness.createSession = async () => { await gate.promise; return 'after-switch'; };
  f.harness.ask = async (id, text) => { f.prompts.push([id, text]); return 'ok'; };
  const created = f.send('/new');
  const task = f.send('请继续');
  gate.resolve();
  await Promise.all([created, task]);
  assert.deepEqual(f.prompts, [['after-switch', '请继续']]);
  assert.deepEqual(f.state.pendingMessages(), []);
});

test('#718: a Host question found only after resolving a DS Bot must not receive a new prompt', async t => {
  const f = await fixture(t, { disabled: true });
  const q = await f.ask();
  assert.equal(await q.delivery, false);
  await f.state.setSession(key, 'previous-part');
  f.harness.resolveDsBotSession = async () => {
    await f.state.setSession(key, sessionId);
    return sessionId;
  };
  await f.send('静态盘点');
  assert.match(f.sent.at(-1).text, /桌面端/);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.state.pendingMessages(), []);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
});

test('#718: a prompt immediately after /new cannot answer the old synced question', async t => {
  const f = await fixture(t);
  const q = await f.ask();
  assert.equal(await q.delivery, true);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  f.harness.createSession = async () => { await gate.promise; return 'after-switch'; };
  f.harness.ask = async (id, text) => { f.prompts.push([id, text]); return 'ok'; };
  const created = f.send('/new');
  const task = f.send('下一项任务');
  gate.resolve();
  await Promise.all([created, task]);
  assert.equal(q.request.signal.aborted, false);
  q.native.resolve(answer);
  assert.deepEqual(await q.result, answer);
  assert.deepEqual(f.prompts, [['after-switch', '下一项任务']]);
  assert.deepEqual(f.state.pendingMessages(), []);
});

test('#718: /status describes only the current conversation backlog without showing its contents', async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve('done'));
  f.harness.ask = async () => { started.resolve(); return release.promise; };
  const running = f.send('开始');
  await started.promise;
  const queued = f.send('保密的后续消息');
  await f.send('/status');
  const status = f.sent.at(-1).text;
  release.resolve('done');
  await Promise.all([running, queued]);
  assert.match(status, /处理中.*1 条.*秒/s);
  assert.doesNotMatch(status, /保密/);
  assert.deepEqual(f.state.pendingMessages(), []);
});
