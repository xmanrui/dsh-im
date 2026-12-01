import assert from 'node:assert/strict';
import test from 'node:test';

import { TuituiController } from '../../../src/channels/tuitui/tuitui-controller.mjs';

function credentialsFixture() {
  const values = new Map();
  return {
    values,
    provider: {
      resolve: async (ref) => (values.has(ref) ? { configured: true, value: values.get(ref) } : { configured: false }),
      set: async (ref, value) => { values.set(ref, value); },
      unset: async (ref) => { values.delete(ref); },
    },
  };
}

function configFixture() {
  const accounts = new Map();
  return {
    accounts,
    store: {
      list: () => [...accounts.values()].map((account) => structuredClone(account)),
      get: (botId) => (accounts.has(botId) ? structuredClone(accounts.get(botId)) : null),
      getByPlatformId: (platformId) => {
        const found = [...accounts.values()].find((account) => account.platformId === platformId);
        return found ? structuredClone(found) : null;
      },
      save: async (account) => { accounts.set(account.botId, structuredClone(account)); return account; },
      remove: async (botId) => accounts.delete(botId),
    },
  };
}

function controllerFixture({ ready = true, inspectToken } = {}) {
  const credentials = credentialsFixture();
  const config = configFixture();
  const runtimes = [];
  const controller = new TuituiController({
    credentials: credentials.provider,
    configStore: config.store,
    logger: { warn() {}, error() {} },
    inspectToken: inspectToken ?? (async (token) => ({
      platformId: token.split(':')[0],
      name: '推推机器人',
      username: 'bot-account',
    })),
    createRuntime: async ({ botId, config: botConfig, token }) => {
      const runtime = {
        botId,
        config: botConfig,
        token,
        agentReportAtStart: botConfig.agentReport === true,
        status: {
          ready,
          connectionState: ready ? 'connected' : 'connecting',
          harnessReachable: ready,
          messagesReceived: 0,
          messagesReplied: 0,
        },
        async start() { if (!ready) throw new Error('socket refused'); },
        async stop() {},
      };
      runtimes.push(runtime);
      return runtime;
    },
  });
  return { controller, config, credentials, runtimes };
}

test('tuitui binds the App ID/Secret pair and stores the combined credential', async () => {
  const { controller, config, credentials } = controllerFixture();
  const status = await controller.bindCredentials({
    appId: 'app-1', appSecret: 'secret', platformId: 'ignored',
  });

  assert.equal(status.totals.configured, 1);
  const [bot] = status.bots;
  assert.equal(bot.state, 'connected');
  const [stored] = [...config.accounts.values()];
  assert.equal(stored.platformId, 'app-1');
  assert.equal(stored.tokenRef.startsWith('DSH_TUITUI_CREDENTIAL_'), true);
  assert.equal(credentials.values.get(stored.tokenRef), 'app-1:secret');
  // The renderer never receives the secret or the internal ref.
  assert.doesNotMatch(JSON.stringify(status), /app-1:secret|DSH_TUITUI_CREDENTIAL_/);
});

test('tuitui binds a pre-joined token and rejects a payload with neither half', async () => {
  const { controller } = controllerFixture();
  await controller.bindCredentials({ token: 'app-2:secret-2' });
  assert.equal(controller.status().totals.configured, 1);

  await assert.rejects(
    () => controller.bindCredentials({ appId: 'app-3' }),
    /App ID 与 App Secret 无效/,
  );
  assert.equal(controller.status().totals.configured, 1);
});

test('tuitui reports agentReport as off for a bot that never opted in', async () => {
  const { controller } = controllerFixture();
  await controller.bindCredentials({ appId: 'app-1', appSecret: 'secret' });
  const [bot] = controller.status().bots;
  assert.equal(bot.agentReport, false);
});

test('tuitui persists the agent report switch and restarts the bot with it', async () => {
  const { controller, config, runtimes } = controllerFixture();
  await controller.bindCredentials({ appId: 'app-1', appSecret: 'secret' });
  const botId = controller.status().bots[0].botId;
  assert.equal(runtimes.at(-1).agentReportAtStart, false);

  const status = await controller.setAgentReport(botId, true);
  assert.equal(status.bots[0].agentReport, true);
  assert.equal(config.accounts.get(botId).agentReport, true);
  assert.equal(runtimes.at(-1).agentReportAtStart, true);

  const off = await controller.setAgentReport(botId, false);
  assert.equal(off.bots[0].agentReport, false);
  assert.equal(config.accounts.get(botId).agentReport, false);
});

test('tuitui hides the connect button target until the bot is connected', async () => {
  const { controller } = controllerFixture({ ready: false });
  await controller.bindCredentials({ appId: 'app-1', appSecret: 'secret' });
  const [bot] = controller.status().bots;
  assert.equal(bot.connected, false);
  assert.equal(bot.state, 'error');
  assert.equal(bot.error.code, 'connection-failed');
});
