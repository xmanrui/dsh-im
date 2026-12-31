import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalStorage } from '../src/channels/shared/document-storage.mjs';
import { createProductionController } from '../plugin-src/host/channels/feishu/production.mjs';
import { buildList } from '../plugin-src/host/channel-list-rpc.mjs';
import { hasConfiguredChannel } from '../plugin-src/host/sidebar-settings.mjs';
import { WeixinStateStore } from '../src/channels/weixin/state-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'channel-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const documentStorage = createLocalStorage(join(root, 'shared'));
  return ['a', 'b'].map(home => ({ dshHome: join(root, home), workspace: root, documentStorage }));
}

test('production Feishu loads shared configuration, workspace, bindings and dedup in another home', async t => {
  const [a, b] = await fixture(t);
  async function start(config) {
    let api;
    const host = await createProductionController({ credentials: {}, emit() {}, typertGateway: { invoke() {}, stream() {} } }, config, {
      Controller: class { constructor(options) { api = options; } async close() {} },
      HarnessClient: class { stopManagedProcess() {} },
      FeishuRuntime: class { constructor(options) { this.state = options.state; } },
      groupHistory: {}, inboundTtl: { stagingRetention() {}, trackStaged() {} },
      createConnectionSupervisor: () => ({ start: () => ({ async close() {} }) }),
    });
    return { api, host };
  }
  const first = await start(a);
  const bot = { id: 'bot1', appId: 'cli_test', secretRef: 'DSH_FEISHU_BOT1', ownerOpenId: 'ou_test', domain: 'feishu' };
  await first.api.configStore.saveBot(bot);
  const runtime = await first.api.createRuntime({ botId: bot.id, config: bot });
  await runtime.state.setSession('group:oc_1', 'session-1');
  await runtime.state.markSeen('om_1');
  await first.host.close();
  assert.equal(await hasConfiguredChannel(b), true);
  assert.ok(await b.documentStorage.read('dsh-feishu/workspaces.json'));
  const second = await start(b);
  const restored = second.api.configStore.getBot(bot.id);
  assert.equal(restored.appId, bot.appId);
  const next = await second.api.createRuntime({ botId: bot.id, config: restored });
  assert.equal(next.state.sessionFor('group:oc_1'), 'session-1');
  assert.equal(next.state.hasSeen('om_1'), true);
  assert.equal((await buildList(b)).channels[0].sessions[0].sessionId, 'session-1');
  await second.api.deleteState({ botId: bot.id, config: restored });
  assert.deepEqual((await buildList(b)).channels, []);
  assert.deepEqual((await buildList(a)).channels, []);
  await second.api.configStore.removeBot(bot.id);
  assert.equal(await hasConfiguredChannel(a), false);
  assert.equal(await a.documentStorage.read('dsh-feishu/workspaces.json'), null);
  await second.host.close();
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'ENOENT' }); };
  const broken = { ...a, documentStorage: { ...a.documentStorage, read: offline, list: offline } };
  await assert.rejects(start(broken), /offline/);
  await assert.rejects(hasConfiguredChannel(broken), /offline/);
  await assert.rejects(buildList(broken), /offline/);
  const denied = await start({ ...a, documentStorage: { ...a.documentStorage, write: offline } });
  await assert.rejects(denied.api.configStore.saveBot(bot), /offline/);
  assert.deepEqual(denied.api.configStore.list(), []);
  await denied.host.close();
  await b.documentStorage.write('dsh-feishu/workspaces.json', '{}');
  await assert.rejects(start(b));
  assert.equal(await b.documentStorage.read('dsh-feishu/workspaces.json'), '{}');
});

test('Weixin shared account excludes private context tokens', async t => {
  const [a, b] = await fixture(t);
  const key = 'dsh-weixin/accounts/bot1/state.json';
  const open = home => new WeixinStateStore(join(home.dshHome, key), { storage: home.documentStorage, key }).load();
  const state = await open(a);
  await state.setSession('chat', 'session-1');
  assert.ok(await a.documentStorage.read(key));
  assert.equal((await open(b)).sessionFor('chat'), 'session-1');
});
