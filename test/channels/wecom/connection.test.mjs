import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WSClient } from '@wecom/aibot-node-sdk';
import { WebSocketServer } from 'ws';

import { WecomRuntime } from '../../../src/channels/wecom/wecom-runtime.mjs';
import { WecomController } from '../../../src/channels/wecom/wecom-controller.mjs';
import { createWecomRpcHandler, WECOM_ENDPOINTS } from '../../../plugin-src/host/channels/wecom/rpc.mjs';
import { normalizeSnapshot } from '../../../plugin-src/client/channels/wecom/api.js';

async function localServer(t) {
  const server = createServer();
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { server, address: '127.0.0.1:' + server.address().port };
}

function fixture(t, wsUrl, { timeout = 2_500, retries = 0, reconnectInterval = 10 } = {}) {
  const logs = [];
  const log = (...args) => logs.push(args);
  const runtime = new WecomRuntime({
    config: { botId: 'bot', remoteBotId: 'remote-bot' },
    secret: 'private-secret',
    state: {}, harness: { ensureRunning: async () => true },
    logger: { debug: log, info: log, warn: log, error: log },
    createBridge: () => ({ waitForIdle: async () => {} }),
    connectTimeoutMs: timeout, maxReconnectAttempts: retries,
    createClient: options => new WSClient({
      ...options, wsUrl, reconnectInterval,
      // The local protocol fixture runs over plain HTTP, the proxy test uses WSS.
      wsOptions: wsUrl.startsWith('ws:') ? { ...options.wsOptions, agent: undefined } : options.wsOptions,
    }),
  });
  t.after(() => runtime.stop());
  return { runtime, logs };
}

async function subscribe(t, onSubscribe, { stallFirst = false } = {}) {
  const { server, address } = await localServer(t);
  const ws = new WebSocketServer({ noServer: true });
  t.after(() => ws.close());
  let handshakes = 0;
  server.on('upgrade', (req, socket, head) => {
    handshakes++;
    if (stallFirst && handshakes === 1) return;
    ws.handleUpgrade(req, socket, head, client => {
      client.once('message', bytes => {
        const frame = JSON.parse(bytes.toString());
        assert.equal(frame.cmd, 'aibot_subscribe');
        onSubscribe(client, frame.headers);
      });
    });
  });
  return { url: 'ws://' + address, handshakes: () => handshakes };
}

test('WeCom real SDK retries a stalled first upgrade within the startup deadline', async t => {
  const { url, handshakes } = await subscribe(t, (client, headers) => {
    client.send(JSON.stringify({ headers, errcode: 0 }));
  }, { stallFirst: true });
  const { runtime, logs } = fixture(t, url, { retries: 2 });
  const status = await runtime.start();
  assert.equal(status.ready, true);
  assert.equal(status.error, null);
  assert.equal(handshakes(), 2);
  const events = logs.filter(([message]) => message === '[dsh-im:wecom] connection')
    .map(([, details]) => details.event);
  assert.deepEqual(events, ['connecting', 'disconnected', 'reconnecting', 'connected', 'authenticated']);
});

test('WeCom retries an unanswered subscription within the original startup deadline', async t => {
  let subscriptions = 0;
  const { url } = await subscribe(t, (client, headers) => {
    if (++subscriptions === 1) return;
    client.send(JSON.stringify({ headers, errcode: 0 }));
  });
  const { runtime, logs } = fixture(t, url, { retries: 1, timeout: 1_500 });
  const status = await runtime.start();
  assert.equal(subscriptions, 2);
  assert.equal(status.ready, true);
  assert.equal(status.error, null);
  const events = logs.filter(([message]) => message === '[dsh-im:wecom] connection')
    .map(([, details]) => details.event);
  assert.deepEqual(events, ['connecting', 'connected', 'disconnected', 'reconnecting', 'connected', 'authenticated']);
});

test('WeCom also bounds subscription waits on SDK reconnect after startup', async t => {
  let first;
  let subscriptions = 0;
  const { url } = await subscribe(t, (client, headers) => {
    subscriptions++;
    if (subscriptions === 1) first = client;
    if (subscriptions === 2) return;
    client.send(JSON.stringify({ headers, errcode: 0 }));
  });
  const { runtime } = fixture(t, url, { retries: 2, timeout: 1_000 });
  await runtime.start();
  first.terminate();
  await t.waitFor(() => {
    assert.equal(subscriptions, 3);
    assert.equal(runtime.status.ready, true);
  }, { timeout: 2_500 });
  // A timer from the old socket must not tear down the authenticated one.
  await delay(500);
  assert.equal(subscriptions, 3);
  assert.equal(runtime.status.ready, true);
  assert.equal(runtime.status.error, null);
});

test('WeCom retains the final subscription timeout and respects the SDK retry limit', async t => {
  const { url, handshakes } = await subscribe(t, () => {});
  const { runtime } = fixture(t, url, { retries: 1, timeout: 1_500 });
  await assert.rejects(runtime.start(), { code: 'connect-timeout' });
  const { details } = runtime.status.error;
  assert.equal(handshakes(), 2);
  assert.equal(details.attempts, 2);
  assert.equal(details.stage, 'credential.verify');
  assert.equal(details.reason, 'timeout');
  assert.equal(details.timeoutMs, 600);
  assert.equal(runtime.status.ready, false);
});

test('WeCom reports a close before the subscription response without exposing the close reason', async t => {
  const { url } = await subscribe(t, client => client.close(1008, 'private-secret'));
  const { runtime, logs } = fixture(t, url);
  await assert.rejects(runtime.start());
  const { details } = runtime.status.error;
  assert.equal(details.stage, 'credential.verify');
  assert.equal(details.reason, 'ERR_STREAM_PREMATURE_CLOSE');
  assert.doesNotMatch(JSON.stringify([logs, details]), /private-secret/);
});

test('WeCom distinguishes a silent subscription from a failed WebSocket upgrade', async t => {
  const { url } = await subscribe(t, () => {});
  const { runtime } = fixture(t, url, { timeout: 500 });
  await assert.rejects(runtime.start(), { code: 'connect-timeout' });
  const { details } = runtime.status.error;
  assert.equal(details.stage, 'credential.verify');
  assert.equal(details.reason, 'timeout');
  assert.equal(details.transport, 'websocket');
  assert.equal(details.host, 'openws.work.weixin.qq.com');
  assert.equal(details.timeoutMs, 500);
  assert.ok(details.durationMs > 0);
});

test('WeCom preserves the subscription rejection through manual binding and redacts SDK output', async t => {
  const { url } = await subscribe(t, (client, headers) => {
    client.send(JSON.stringify({ headers, errcode: 40014, errmsg: 'bad private-secret wss://user:pass@some-host/' }));
  });
  const { runtime, logs } = fixture(t, url);
  const bots = [];
  const controller = new WecomController({
    qrAuth: { start: async () => ({}), poll: async () => ({}) },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {} },
    configStore: { list: () => bots, getByRemoteBotId: () => undefined,
      save: async config => bots.push(config), remove: async () => {} },
    createRuntime: async () => runtime,
    logger: { warn() {}, error() {} },
  });
  t.after(() => controller.close());
  const rpc = createWecomRpcHandler(controller);
  const result = await rpc(WECOM_ENDPOINTS.bindCredentials, { botId: 'remote-bot', secret: 'private-secret' });
  assert.equal(result.ok, true);
  const status = normalizeSnapshot(result.value);
  assert.equal(status.totals.connected, 0);
  const { details } = status.bots[0].error;
  assert.equal(details?.stage, 'credential.verify');
  assert.equal(details.reason, 'EAUTH');
  assert.equal(details.providerCode, '40014');
  assert.equal(details.referenceId, runtime.status.error.details.referenceId);
  assert.doesNotMatch(JSON.stringify([result, status, logs]), /private-secret|user:pass|some-host|remote-bot/);
});

test('WeCom retains the failed upgrade response when SDK reconnects are exhausted', async t => {
  const { server, address } = await localServer(t);
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
  const { runtime } = fixture(t, 'ws://' + address);
  await assert.rejects(runtime.start());
  const { details } = runtime.status.error;
  assert.equal(details.stage, 'connection.start');
  assert.equal(details.httpStatus, 403);
  assert.equal(details.reason, 'http-error');
  assert.equal(details.attempts, 1);
});

test('WeCom startup deadline does not replace an upgrade failure during SDK backoff', async t => {
  const { server, address } = await localServer(t);
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n'));
  const { runtime } = fixture(t, 'ws://' + address, { retries: 2, reconnectInterval: 5_000, timeout: 500 });
  await assert.rejects(runtime.start());
  assert.equal(runtime.status.error.details.httpStatus, 503);
  assert.equal(runtime.status.error.details.reason, 'http-error');
});

test('WeCom WSS uses the Node proxy agent and respects its NO_PROXY exclusions', async t => {
  const { server, address } = await localServer(t);
  let tunnels = 0;
  server.on('connect', (_, socket) => {
    tunnels++;
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  const { server: target, address: destination } = await localServer(t);
  let direct = 0;
  target.on('connection', socket => { direct++; socket.destroy(); });
  const previous = https.globalAgent;
  t.after(() => { https.globalAgent = previous; });
  for (const NO_PROXY of ['', '127.0.0.1']) {
    const proxyEnv = { HTTPS_PROXY: 'http://alice:proxy-pass@' + address, NO_PROXY };
    const agent = new https.Agent({ proxyEnv });
    t.after(() => agent.destroy());
    if (!agent.options.proxyEnv || !process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) {
      return t.skip('Node does not support environment proxy agents');
    }
    https.globalAgent = agent;
    const { runtime, logs } = fixture(t, 'wss://' + destination);
    await assert.rejects(runtime.start());
    const { details } = runtime.status.error;
    assert.equal(tunnels, 1);
    assert.equal(direct, NO_PROXY ? 1 : 0);
    if (!NO_PROXY) {
      assert.equal(details.proxyConfigured, true);
      assert.equal(details.httpStatus, 407);
      assert.equal(details.reason, 'ERR_PROXY_CONNECTION_FAILED');
    }
    assert.doesNotMatch(JSON.stringify([logs, details]), /proxy-pass|alice|127\.0\.0\.1/);
  }
});
