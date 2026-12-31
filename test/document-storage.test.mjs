import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntime } from '../plugin-src/host/opendal-runtime.mjs';
import { createLocalStorage, createOperatorStorage } from '../src/channels/shared/document-storage.mjs';
import { openStorage, testConnection } from '../plugin-src/host/storage-service.mjs';

const key = 'dsh-feishu/bots/a/state.json';
const config = { provider: 'minio', endpoint: 'http://localhost:9000', region: 'us-east-1', bucket: 'test', prefix: 'tenant/a' };
const credentials = { accessKeyId: 'example', secretAccessKey: 'hidden' };
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'im-doc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

class Memory {
  files = new Map();
  async write(path, bytes) { this.files.set(path, Buffer.from(bytes)); }
  async read(path) {
    if (!this.files.has(path)) throw Object.assign(Error('missing'), { code: 'NotFound' });
    return this.files.get(path);
  }
  async delete(path) { this.files.delete(path); }
  async lister(prefix, { recursive }) {
    const paths = [...this.files.keys()].filter(p => p.startsWith(prefix) && (recursive || !p.slice(prefix.length).includes('/')));
    return { async next() { const p = paths.shift(); return p ? { path: () => p } : null; } };
  }
}

async function contract(store) {
  assert.equal(await store.read(key), null);
  await store.write(key, '中文\r\n');
  assert.equal(await store.read(key), '中文\r\n');
  await store.write(key, '');
  assert.equal(await store.read(key), '');
  const keys = [key, 'dsh-feishu/config.json', 'dsh-feishu/workspaces.json', 'dsh-feishu/state.json', 'dsh-weixin/accounts/a@im.bot/state.json'];
  for (const k of keys) await store.write(k, '{}\n');
  await store.migration.write('status.json', 'ready');
  assert.equal(await store.migration.read('status.json'), 'ready');
  assert.deepEqual(await store.list(''), keys.sort());
  assert.deepEqual(await store.list('dsh-feishu/bots/'), [key]);
  await store.delete(key);
  assert.equal(await store.read(key), null);
  for (const bad of ['../config.json', `/${key}`, 'dsh-x/config.json', 'dsh-feishu/accounts/a/state.json', 'dsh-feishu/credentials.json', 'dsh-feishu/history.sqlite', 'dsh-feishu/workspaces/a/state.json', 'dsh-feishu/bots/../state.json', 'dsh-feishu/bots/a\\b/state.json', '.probe/a.json', '.migration/status.json']) {
    await assert.rejects(store.read(bad));
    await assert.rejects(store.write(bad, 'x'));
    await assert.rejects(store.delete(bad));
  }
  for (const bad of ['dsh-fei', '/', 'dsh-feishu/bots/a', 'dsh-feishu/../', 'dsh-feishu/workspaces/']) await assert.rejects(store.list(bad));
}

test('local contract, private atomic replacement and symlink exclusion', async t => {
  const root = await temp(t);
  const store = await openStorage({ root, env: { DSH_IM_OPENDAL_DIR: root } });
  await contract(store);
  const base = join(root, 'integrations');
  await store.write(key, 'one');
  const before = await stat(join(base, key));
  assert.equal(before.mode & 0o777, 0o600);
  assert.equal((await stat(join(base, key, '..'))).mode & 0o777, 0o700);
  await store.write(key, 'two');
  assert.notEqual((await stat(join(base, key))).ino, before.ino);
  await symlink(join(base, 'dsh-feishu/bots/a'), join(base, 'dsh-feishu/bots/b'));
  await symlink(join(base, key), join(base, 'dsh-weixin/state.json'));
  for (const link of ['dsh-feishu/bots/b/state.json', 'dsh-weixin/state.json']) {
    await assert.rejects(store.read(link));
    await assert.rejects(store.write(link, 'bad'));
    await assert.rejects(store.delete(link));
    assert.ok(!(await store.list('')).includes(link));
  }
  await writeFile(join(base, key), Buffer.from([255]));
  await assert.rejects(createLocalStorage(base).read(key));
});

test('operator contract and complete tenant boundary', async () => {
  const op = new Memory();
  await op.write(`tenant/ab/${key}`, 'private');
  await op.write('tenant/a/dsh-feishu/credentials.json', 'private');
  await contract(createOperatorStorage(op, 'tenant/a'));
  assert.equal((await op.read(`tenant/ab/${key}`)).toString(), 'private');
  assert.ok(op.files.has('tenant/a/dsh-feishu/config.json'));
});

test('no fallback on unavailable bucket, timeout, denied write or late page failure', async () => {
  const op = new Memory();
  const store = createOperatorStorage(op, 'a');
  op.lister = async () => { throw Error('NoSuchBucket hidden'); };
  await assert.rejects(store.read(key), /^Error: STORAGE_LIST_FAILED$/);
  op.read = async () => { throw Error('timeout hidden'); };
  await assert.rejects(store.read(key), /^Error: STORAGE_READ_FAILED$/);
  op.write = async () => { throw Error('denied hidden'); };
  await assert.rejects(store.write(key, 'x'), /^Error: STORAGE_WRITE_FAILED$/);
  let first = true;
  op.lister = async () => ({ async next() {
    if (!first) throw Error('late');
    first = false;
    return { path: () => `a/${key}` };
  } });
  await assert.rejects(store.list(''), /LIST_FAILED/);
});

test('host restricts provider options, maps credentials and cleans random probes even after write failure', async () => {
  const op = new Memory();
  const paths = [];
  const runtime = { async load() { return class {
    constructor(scheme, options) { op.scheme = scheme; op.options = options; return op; }
  }; } };
  const args = { config, credentials, runtime };
  op.delete = async path => { paths.push(path); op.files.delete(path); };
  for (const provider of ['minio', 's3', 'oss', 'cos']) {
    await testConnection({ ...args, config: { ...config, provider } });
    assert.equal(op.scheme, provider === 'minio' ? 's3' : provider);
    assert.equal(op.options[provider === 'cos' ? 'secret_id' : 'access_key_id'], 'example');
    assert.equal(op.options[{ cos: 'secret_key', oss: 'access_key_secret' }[provider] ?? 'secret_access_key'], 'hidden');
    assert.equal(op.files.size, 0);
  }
  op.write = async path => { op.files.set(path, 'partial'); throw Error('hidden'); };
  await assert.rejects(testConnection(args), /WRITE_FAILED/);
  assert.equal(op.files.size, 0);
  assert.equal(new Set(paths).size, 5);
  assert.ok(paths.every(p => p.startsWith('tenant/a/.probe/')));
  for (const patch of [{ provider: 'memory' }, { root: 'x' }, { prefix: '../a' }, { prefix: '' }, { endpoint: 'https://user:hidden@example.com' }]) {
    await assert.rejects(openStorage({ ...args, config: { ...config, ...patch } }), /STORAGE_CONFIG_INVALID/);
  }
});

test('probe preserves sanitized primary and cleanup failures', async () => {
  const op = new Memory();
  const args = { config, credentials, runtime: { load: async () => class { constructor() { return op; } } } };
  op.delete = async () => { throw Error('hidden'); };
  await assert.rejects(testConnection(args), { message: 'STORAGE_DELETE_FAILED' });
  op.write = async () => { throw Error('hidden'); };
  await assert.rejects(testConnection(args), error => {
    assert.equal(error.message, 'STORAGE_WRITE_FAILED');
    assert.equal(error.cleanupError.message, 'STORAGE_DELETE_FAILED');
    assert.doesNotMatch(JSON.stringify(error), /hidden/);
    return true;
  });
});

test('list rejects unrelated results returned by a cursor', async () => {
  const paths = [`tenant/ab/${key}`, 'tenant/a/.probe/x.json', 'tenant/a/dsh-feishu/credentials.json',
    'tenant/a/dsh-feishu/bots/ab/state.json', `tenant/a/${key}`];
  const op = new Memory();
  op.lister = async () => ({ async next() { const p = paths.shift(); return p ? { path: () => p } : null; } });
  assert.deepEqual(await createOperatorStorage(op, config.prefix).list('dsh-feishu/bots/a/'), [key]);
});

const dir = process.env.DSH_TEST_OPENDAL_DIR;
test('npm opendal native memory contract', { skip: !dir }, async () => {
  const Operator = await loadRuntime(dir);
  await contract(createOperatorStorage(new Operator('memory'), 'tenant/a'));
});
