import { managementFetch } from '../../fixtures/management-rpc.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SET_AGENT_REPORT_ENDPOINT,
  TUITUI_ENDPOINTS,
  apply,
  createTuituiRpcHandler,
  inject,
  name,
} from '../../../plugin-src/host/channels/tuitui/index.mjs';

function controllerFixture(overrides = {}) {
  const calls = [];
  return {
    calls,
    controller: {
      status: () => ({
        schemaVersion: 1,
        revision: 1,
        state: 'disconnected',
        bots: [],
        totals: { configured: 0, connected: 0 },
      }),
      bindCredentials: async (payload) => {
        calls.push(['bindCredentials', payload]);
        // A careless controller echoing its input must still not leak the secret.
        return { bots: [], echoed: payload };
      },
      setAgentReport: async (botId, enabled) => {
        calls.push(['setAgentReport', botId, enabled]);
        return { bots: [{ botId, agentReport: enabled }] };
      },
      reconnectBot: async () => ({ bots: [] }),
      deleteBot: async () => ({ bots: [] }),
      sendConnectionTest: async () => ({ sent: true }),
      ...overrides,
    },
  };
}

test('tuitui host registers its own RPC channel and requires the credential services', async () => {
  assert.equal(name, 'dsh-im-tuitui-host');
  assert.deepEqual(inject, ['connection', 'credentials', 'typertGateway']);

  let registration;
  const dispose = async () => {};
  const ctx = {
    connection: {
      fetch: managementFetch((channel, handler, options) => {
        registration = { channel, handler, options };
        return dispose;
      }),
    },
  };
  const returned = await apply(ctx, { controller: controllerFixture().controller });
  assert.equal(returned, dispose);
  assert.equal(registration.channel, '/tuitui');
  assert.equal(registration.options.path, '/api/dsh-im/tuitui');

  const result = await registration.handler('connection.status', {}, undefined, {
    host: '192.168.1.100:3080', origin: 'http://192.168.1.100:3080',
  });
  assert.equal(result.ok, true);
});

test('tuitui RPC joins the two form fields and keeps the secret host-only', async () => {
  const { controller, calls } = controllerFixture();
  const handler = createTuituiRpcHandler(controller);
  // The shared token endpoint requires the combined credential to look like one.
  const appSecret = 's3cret-0123456789abcdef';

  const result = await handler(TUITUI_ENDPOINTS.bindCredentials, { appId: 'app-1', appSecret });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['bindCredentials', { token: `app-1:${appSecret}` }]]);
  // Neither the combined credential nor either half survives the response, even
  // when the controller echoes its input back.
  assert.doesNotMatch(JSON.stringify(result), /s3cret|appSecret|app-1|"token"/);
});

test('tuitui RPC rejects malformed bind payloads before any credential work', async () => {
  const { controller, calls } = controllerFixture();
  const handler = createTuituiRpcHandler(controller);

  for (const payload of [
    {},
    { appId: 'app-1' },
    { appSecret: 'secret' },
    { appId: '   ', appSecret: 'secret' },
    { appId: 'app-1', appSecret: '   ' },
    { appId: 'app-1', appSecret: 'secret', token: 'x' },
    { appId: 'a'.repeat(4_096), appSecret: 'b' },
    // Too short for the shared token endpoint once joined.
    { appId: 'a', appSecret: 'b' },
  ]) {
    const result = await handler(TUITUI_ENDPOINTS.bindCredentials, payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'bad-request');
  }
  assert.deepEqual(calls, []);
});

test('tuitui RPC toggles agent reporting and validates the payload', async () => {
  const { controller, calls } = controllerFixture();
  const handler = createTuituiRpcHandler(controller);

  const enabled = await handler(SET_AGENT_REPORT_ENDPOINT, { botId: 'tuitui_bot', enabled: true });
  assert.equal(enabled.ok, true);
  assert.deepEqual(calls, [['setAgentReport', 'tuitui_bot', true]]);
  assert.equal(enabled.value.bots[0].agentReport, true);

  for (const payload of [
    {},
    { botId: 'tuitui_bot' },
    { botId: 'tuitui_bot', enabled: 'yes' },
    { botId: 'has space', enabled: true },
    { botId: 'tuitui_bot', enabled: true, extra: 1 },
  ]) {
    const result = await handler(SET_AGENT_REPORT_ENDPOINT, payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'bad-request');
  }
  assert.equal(calls.length, 1);
});

test('tuitui RPC turns a controller failure into a channel-safe error', async () => {
  const handler = createTuituiRpcHandler(controllerFixture({
    setAgentReport: async () => { throw new Error('internal detail'); },
  }).controller);
  const result = await handler(SET_AGENT_REPORT_ENDPOINT, { botId: 'tuitui_bot', enabled: false });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'tuitui-operation-failed');
  assert.doesNotMatch(JSON.stringify(result), /internal detail/);
});

test('tuitui RPC honours an already-cancelled request', async () => {
  const controller = new AbortController();
  controller.abort();
  const handler = createTuituiRpcHandler(controllerFixture().controller);
  const result = await handler(TUITUI_ENDPOINTS.status, {}, controller.signal);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'cancelled');
});
