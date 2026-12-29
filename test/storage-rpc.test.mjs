import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createImHostPlugin } from '../plugin-src/host/index.mjs';

const config = { provider: 'minio', endpoint: 'http://localhost:9000', bucket: 'test', region: 'local', prefix: 'tenant' };
const credentials = { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret' };
const key = 'dsh-feishu/state.json';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'storage-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const objects = new Map(), secrets = new Map();
  class Operator {
    async write(k, v) { objects.set(k, Buffer.from(v)); }
    async read(k) {
      if (!objects.has(k)) throw Object.assign(Error('missing'), { code: 'NotFound' });
      return objects.get(k);
    }
    async delete(k) { objects.delete(k); }
    async lister(prefix) {
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix));
      return { next() { const k = keys.shift(); return k ? { path: () => k } : null; } };
    }
  }
  let installs = 0;
  const runtime = { load: async () => Operator, detect: async () => ({ ready: true, preinstalled: false }), install: async () => { installs++; } };
  async function boot(home = root, env = {}) {
    const routes = new Map();
    let storage;
    const noop = () => {};
    const internals = { storageRuntime: runtime, storageEnv: env, installHostLanguage: noop, installInjectedContext: noop,
      installInboundTtlRpc: noop, installDeliverySyncRpc: noop, installUpdateRpc: noop };
    for (const name of ['Weixin','Dingtalk','Wecom','WecomApp','Qq','Slack','Telegram','Discord','Whatsapp','IMessage','Email','Matrix','Office']) internals['apply' + name] = noop;
    internals.applyFeishu = (_, options) => { storage = options.documentStorage; };
    await createImHostPlugin(internals).apply({
      credentials: { set: (k, v) => secrets.set(k, v), resolve: k => ({ value: secrets.get(k) }) },
      connection: { fetch: { register: route => routes.set(route.path, route) } }, logger: { error: noop },
    }, { dshHome: home, rpcAuthority: 'loopback' });
    const route = routes.get('/api/dsh-im/dsh-im-storage');
    assert.ok(route, 'storage route registered');
    async function call(method, payload = {}, origin = 'http://localhost') {
      const res = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST',
        headers: { host: 'localhost', origin, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: '1', method: 'dsh-im/dsh-im-storage', payload: { method, payload } }) }));
      if (!res.ok) return res.status;
      const { result } = await res.json();
      assert.doesNotMatch(JSON.stringify(result), /synthetic/);
      return result;
    }
    return { storage, call };
  }
  return { root, boot, objects, secrets, runtime, installs: () => installs };
}

test('saved probe is bound to Host target after restart', async t => {
  const { boot } = await fixture(t);
  const initial = await boot();
  assert.equal((await initial.call('migrate', { config, credentials })).ok, true);
  const { call } = await boot();
  assert.deepEqual(await call('probe'), { ok: true, value: { connected: true } });
  assert.equal((await call('probe', { config: { ...config, bucket: 'other' } })).ok, false);
});

test('COS activation stores a DSH identifier and restarts after offline reference repair', async t => {
  const { root, boot, secrets } = await fixture(t);
  const { call } = await boot();
  assert.equal((await call('migrate', { config: { ...config, provider: 'cos' }, credentials })).ok, true);
  const file = join(root, 'integrations/dsh-im/storage.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.match(saved.ref, /^[A-Za-z_][A-Za-z0-9_]*$/);
  assert.match(saved.ref, /^DSH_IM_STORAGE_[0-9a-f]{32}$/);
  assert.equal(saved.ref.length, 47);
  assert.equal(secrets.get(saved.ref), JSON.stringify(credentials));
  assert.equal((await (await boot()).call('status')).value.mode, 'remote');
  const { writeFile } = await import('node:fs/promises');
  const legacy = saved.ref.slice(15).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, 'dsh-im-storage-$1-$2-$3-$4-$5');
  await writeFile(file, JSON.stringify({ ...saved, ref: legacy }));
  assert.equal((await (await boot()).call('status')).value.mode, 'remote');
  for (const ref of [[saved.ref], 'DSH_IM_STORAGE_CONFIG', saved.ref.slice(1), legacy.replace('-', '_')]) {
    secrets.set(String(ref), JSON.stringify(credentials));
    await writeFile(file, JSON.stringify({ ...saved, ref }));
    const failed = await boot();
    assert.equal(failed.storage, undefined);
    assert.equal((await failed.call('status')).value.lastError, 'STORAGE_CONFIG_INVALID');
  }
});

test('Host storage authority, explicit install, probe cleanup and validation', async t => {
  const f = await fixture(t);
  const { call } = await f.boot();
  assert.equal((await call('status')).value.mode, 'local');
  assert.equal(await call('install', {}, 'https://example.org'), 403);
  assert.equal((await call('install', { command: 'ignored' })).ok, false);
  assert.equal(f.installs(), 0);
  assert.equal((await call('install')).ok, true);
  assert.equal(f.installs(), 1);
  assert.equal((await call('probe', { config, credentials })).ok, true);
  assert.equal(f.objects.size, 0);
});

test('Host migrates, writes through the same gate, restarts, attaches and rejects damaged targets', async t => {
  const { root, boot, objects, runtime } = await fixture(t);
  const { storage, call } = await boot();
  await storage.write(key, '{}');
  assert.equal((await call('migrate', { config, credentials })).ok, false);
  const original = '{"sessions":{"chat":"1"}}';
  await storage.write(key, original);
  const migrated = await call('migrate', { config, credentials });
  assert.equal(migrated.ok, true, migrated.error?.code);
  assert.equal(migrated.value.mode, 'remote');
  assert.equal(migrated.value.phase, 'ready');
  assert.equal((await call('probe')).value.connected, true);
  assert.equal(await storage.read(key), original);
  await storage.write(key, '{"sessions":{}}');
  assert.equal(await readFile(join(root, 'integrations', key), 'utf8'), original);
  assert.doesNotMatch(await readFile(join(root, 'integrations/dsh-im/storage.json'), 'utf8'), /synthetic/);
  assert.equal(await (await boot()).storage.read(key), '{"sessions":{}}');
  const second = await boot(join(root, 'other'));
  assert.equal((await second.call('migrate', { config, credentials })).ok, false);
  assert.equal((await second.call('attach', { config, credentials })).value.phase, 'restart');
  const env = { DSH_IM_STORAGE_CONFIG: JSON.stringify(config), DSH_IM_STORAGE_ACCESS_KEY_ID: credentials.accessKeyId, DSH_IM_STORAGE_SECRET_ACCESS_KEY: credentials.secretAccessKey };
  assert.equal(await (await boot(join(root, 'deployment'), env)).storage.read(key), '{"sessions":{}}');
  const marker = 'tenant/.migration/migration.json';
  const saved = objects.get(marker);
  objects.delete(marker);
  const broken = await boot();
  assert.equal(broken.storage, undefined);
  assert.equal((await broken.call('status')).value.lastError, 'STORAGE_INCOMPLETE');
  assert.equal((await broken.call('migrate', { config, credentials })).error.code, 'STORAGE_FROZEN');
  await assert.rejects(storage.delete(key), /INCOMPLETE/);
  assert.ok((await call('status')).value.lastWrite);
  objects.set(marker, saved);
  const load = runtime.load;
  runtime.load = async () => { throw Error('synthetic-secret'); };
  const offline = await boot();
  assert.equal(offline.storage, undefined);
  assert.equal((await offline.call('status')).value.lastError, 'STORAGE_UNAVAILABLE');
  runtime.load = load;
  assert.equal((await offline.call('retryStorage')).value.phase, 'restart');
  assert.equal(await (await boot()).storage.read(key), '{"sessions":{}}');
});
