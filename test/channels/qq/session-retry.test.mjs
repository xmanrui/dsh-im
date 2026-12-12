import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { WebSocketServer } from 'ws';
import { QqController } from '../../../src/channels/qq/qq-controller.mjs';
import { QqRuntime } from '../../../src/channels/qq/qq-runtime.mjs';
import { ConnectionSupervisor } from '../../../plugin-src/host/channels/qq/connection-supervisor.mjs';

const config = { botId: 'qq_test', appId: 'test', secretRef: 'ref', ownerUserOpenid: '*' };
const harness = { ensureRunning: async () => true };
const logger = { info() {}, error() {}, warn() {} };

function setup(t, createBot, configs = [config]) {
  const runtimes = [];
  const controller = new QqController({
    qrAuth: { start() {} },
    configStore: {
      list: () => configs, get: id => configs.find(c => c.botId === id), save() {}, remove() {},
    },
    credentials: { resolve: async () => ({ value: 'private-secret' }), set() {}, unset() {} },
    createRuntime(options) {
      const runtime = new QqRuntime({ ...options, harness, state: {}, logger, createBot, connectTimeoutMs: 5000 });
      runtimes.push(runtime);
      return runtime;
    },
    logger,
  });
  t.after(() => controller.close());
  return { controller, runtimes };
}

// Exercise the actual SDK timer, token manager and opcode handling. No QQ
// credentials or external servers are used.
test('QQ 4903 and pre-READY opcode 9 stop SDK retries and reuse the cached token', async t => {
  const requests = { tokens: 0, identifies: 0 };
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/app/getAppAccessToken') {
      requests.tokens++;
      res.end(JSON.stringify({ access_token: 'local-token', expires_in: 3600 }));
    } else if (req.url === '/gateway') {
      res.end(JSON.stringify({ url: 'ws://127.0.0.1:' + server.address().port }));
    } else {
      res.writeHead(404).end();
    }
  });
  const gateway = new WebSocketServer({ server });
  gateway.on('connection', socket => {
    socket.on('message', raw => {
      const { op } = JSON.parse(raw);
      if (op !== 2) return;
      requests.identifies++;
      if (requests.identifies === 1) socket.close(4903, 'untrusted-reason');
      else if (requests.identifies === 2) {
        socket.send(JSON.stringify({ op: 9, d: false }));
        socket.close(4903, 'create session error');
      } else socket.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'ready' } }));
    });
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const client of gateway.clients) client.terminate();
    gateway.close();
    server.close();
    server.closeAllConnections();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  let bot;
  const { controller, runtimes } = setup(t, options => {
    bot = new QQBot({ ...options, baseUrl, tokenBaseUrl: baseUrl });
    return bot;
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = (await controller.initialize()).bots[0];
  assert.equal(first.error.code, 'qq-session-rejected');
  assert.equal(first.error.details.providerCode, '4903');
  assert.doesNotMatch(JSON.stringify(first), /untrusted-reason|private-secret|local-token/);
  assert.match(first.health.summary, /4903/);
  assert.equal(bot.connectionState, 'idle');
  t.mock.timers.tick(59_999);
  await controller.initialize();
  await assert.rejects(controller.reconnectBot(config.botId), { code: 'qq-session-rejected' });
  assert.deepEqual(requests, { tokens: 1, identifies: 1 });
  t.mock.timers.tick(1);
  const second = (await controller.initialize()).bots[0];
  assert.equal(second.error.details.providerCode, 'OP_9');
  assert.equal(bot.connectionState, 'idle');
  assert.equal(runtimes[0].sessionRetryAt - Date.now(), 120_000);
  t.mock.timers.tick(120_000);
  const [restored] = await Promise.all([controller.initialize(), controller.initialize()]);
  assert.equal(restored.bots[0].connected, true);
  assert.equal(restored.bots[0].error, null);
  assert.deepEqual(requests, { tokens: 1, identifies: 3 });
  assert.equal(runtimes.length, 1);
});

class Bot extends EventEmitter {
  starts = 0;
  use() {}
  async sendText() {}
  start() {
    this.starts++;
    this.run = Promise.withResolvers();
    queueMicrotask(() => this.identify());
    return this.run.promise;
  }
  stop() { this.run?.resolve(); }
  refuse() { this.emit('disconnected', { code: 4903, willReconnect: true }); }
  identify() { this.emit('ready', {}); }
}

test('QQ session refusals pause only the affected bot and a successful manual probe resets the budget', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const bot = new Bot();
  const other = new Bot();
  bot.identify = bot.refuse;
  const { controller, runtimes } = setup(t, options => options.appId === 'test' ? bot : other,
    [config, { ...config, botId: 'qq_other', appId: 'other' }]);
  for (const [index, delay] of [60_000, 120_000, 300_000, 300_000].entries()) {
    const status = await controller.initialize();
    assert.deepEqual(status.totals, { configured: 2, connected: 1 });
    assert.equal(runtimes[0].sessionRetryAt - Date.now(), delay);
    t.mock.timers.tick(delay - 1);
    await controller.initialize();
    assert.equal(bot.starts, index + 1);
    t.mock.timers.tick(1);
  }
  const paused = (await controller.initialize()).bots[0];
  assert.match(paused.health.summary, /暂停/);
  t.mock.timers.tick(24 * 3600_000);
  await controller.initialize();
  assert.equal(bot.starts, 5);
  assert.equal(other.starts, 1);
  assert.equal(runtimes.length, 2);
  bot.identify = Bot.prototype.identify;
  const restored = await controller.reconnectBot(config.botId);
  assert.equal(restored.totals.connected, 2);
  assert.equal(bot.listenerCount('message'), 1);
  bot.refuse();
  bot.emit('ready');
  assert.equal(controller.status().bots[0].connected, false);
  assert.equal(runtimes[0].sessionRetryAt - Date.now(), 60_000);
  await controller.close();
  t.mock.timers.tick(60_000);
  await controller.initialize();
  assert.equal(bot.starts, 6);
});

test('QQ leaves authentication, transient disconnects and invalid RESUME fallback to the SDK', async t => {
  const bot = new Bot();
  const { controller, runtimes } = setup(t, () => bot);
  await controller.initialize();
  for (const code of [4004, 4902, 4009]) {
    bot.emit('disconnected', { code, willReconnect: true });
    assert.equal((await controller.initialize()).bots[0].state, 'connecting');
    bot.emit('connection', 'resuming');
    bot.emit('connection', 'connecting');
    bot.emit('disconnected', { code: 1000, reason: 'Invalid gateway session', willReconnect: true });
    assert.equal(runtimes[0].sessionRetryAt, null);
    bot.emit('resumed');
    assert.equal(controller.status().bots[0].connected, true);
  }
  assert.equal(bot.starts, 1);
});

test('QQ supervisor skips the fast retry loop when only a refused bot is offline', async t => {
  const bot = new Bot();
  bot.identify = bot.refuse;
  const { controller } = setup(t, () => bot);
  const timers = [];
  const supervisor = new ConnectionSupervisor({
    controller, harness, logger,
    setTimeoutImpl(fn, delay) { timers.push({ fn, delay }); }, clearTimeoutImpl() {},
  }).start();
  t.after(() => supervisor.close());
  timers.shift().fn();
  await supervisor.ready;
  assert.equal(timers[0].delay, 15_000);
});
