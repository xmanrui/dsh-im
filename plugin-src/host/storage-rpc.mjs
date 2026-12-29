import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { registerManagementRpc } from '../management-rpc.mjs';
import { createOpenDALRuntime } from './opendal-runtime.mjs';
import { openStorage, testConnection } from './storage-service.mjs';
import { checkTarget, storageGate, switchStorage } from './storage-migration.mjs';

const codes = new Set(['STORAGE_INCOMPLETE','STORAGE_CONFLICT','STORAGE_VERIFY_FAILED','STORAGE_TIMEOUT',
  'STORAGE_CONFIG_INVALID','STORAGE_PRIVATE_FIELD','STORAGE_FROZEN','STORAGE_DEPLOYED',
  'STORAGE_BUSY','STORAGE_PROBE_FAILED','OPENDAL_NPM_UNAVAILABLE','OPENDAL_VERSION']);
function safe(error) {
  return codes.has(error?.message) ? error.message : 'STORAGE_UNAVAILABLE';
}
function invalid() { throw Error('STORAGE_CONFIG_INVALID'); }
function parse(raw) {
  try { return JSON.parse(raw); } catch { invalid(); }
}
async function bounded(task, ms) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('STORAGE_TIMEOUT')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export async function startStorage(ctx, options, { storageEnv: env = process.env, storageRuntime } = {}) {
  const root = resolve(options.dshHome ?? env.DSH_HOME ?? join(homedir(), '.dsh'));
  const dir = join(root, 'integrations', 'dsh-im');
  const file = join(dir, 'storage.json');
  const runtime = storageRuntime ?? createOpenDALRuntime({ root: join(dir, 'opendal'), env });
  const deployed = env.DSH_IM_STORAGE_CONFIG !== undefined;
  let config, source, gate = storageGate(null), busy = true;
  let phase = 'initializing', lastError = null, lastWrite = null, failedFile = null;
  let component = { ready: false, preinstalled: Boolean(env.DSH_IM_OPENDAL_DIR), version: '0.50.0' };
  async function detect() {
    const { ready, preinstalled } = await runtime.detect();
    component = { ...component, ready: !!ready, preinstalled: !!preinstalled };
  }
  function snapshot() {
    return { mode: config ? 'remote' : 'local', config: config ?? null, deployed, phase, busy,
      lastError, failedFile, lastWrite, runtime: component };
  }
  function failure(error) {
    lastError = safe(error);
    failedFile = typeof error?.file === 'string' && /^dsh-[a-z-]+\/(?:[\w-]+\/){0,3}(?:config|workspaces|state)\.json$/.test(error.file) ? error.file : null;
  }
  async function connect() {
    const raw = deployed ? null : await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT' || config) throw error;
      return null;
    });
    if (!deployed && raw === null) return openStorage({ root });
    const saved = deployed ? { config: parse(env.DSH_IM_STORAGE_CONFIG) } : parse(raw);
    if (!saved?.config) invalid();
    if (!deployed) {
      if (typeof saved.ref !== 'string') invalid();
      const legacy = /^dsh-im-storage-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(saved.ref);
      if (legacy) saved.ref = `DSH_IM_STORAGE_${legacy[1].replaceAll('-', '')}`;
      if (!/^DSH_IM_STORAGE_[a-f0-9]{32}$/.test(saved.ref)) invalid();
    }
    const credentials = deployed ? { accessKeyId: env.DSH_IM_STORAGE_ACCESS_KEY_ID,
      secretAccessKey: env.DSH_IM_STORAGE_SECRET_ACCESS_KEY } : parse((await ctx.credentials.resolve(saved.ref))?.value);
    const target = await openStorage({ root, runtime, config: saved.config, credentials });
    config = saved.config;
    await checkTarget(target);
    return target;
  }
  async function run(method, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid();
    if (method === 'probe' && Object.keys(payload).length === 0) {
      if (!config || !source || phase !== 'ready') invalid();
      await source.migration.read('migration.json').then(raw => {
        if (!raw) throw Error('STORAGE_INCOMPLETE');
      });
      return { connected: true };
    }
    if (method === 'install' || method === 'retryStorage') {
      if (Object.keys(payload).length) invalid();
      if (method === 'install') {
        await runtime.install();
        await detect();
      } else {
        if (phase !== 'failed') invalid();
        await connect();
        phase = 'restart';
        lastError = failedFile = null;
      }
      return snapshot();
    }
    if (!['inspect', 'probe', 'migrate', 'attach'].includes(method) || Object.keys(payload).length !== 2 || !payload.config || !payload.credentials) invalid();
    const args = { root, runtime, config: payload.config, credentials: payload.credentials };
    if (method === 'probe') {
      await testConnection(args);
      return { connected: true };
    }
    if (deployed) throw Error('STORAGE_DEPLOYED');
    const target = await openStorage(args);
    const { provider, bucket, endpoint, region, prefix } = args.config;
    const destination = JSON.stringify([provider, bucket, new URL(endpoint).origin, region, prefix]);
    if (method === 'inspect') {
      if (phase === 'ready' && config && config.bucket === bucket && config.prefix === prefix &&
          new URL(config.endpoint).origin === new URL(endpoint).origin) return { kind: 'current' };
      const { inspectTarget } = await import('./storage-migration.mjs');
      return inspectTarget(source, target, destination);
    }
    if (!source && method !== 'attach') throw Error('STORAGE_FROZEN');
    await switchStorage({ source, gate, target, destination, attach: method === 'attach', async activate() {
      const ref = `DSH_IM_STORAGE_${randomUUID().replaceAll('-', '')}`;
      const tmp = join(dir, `${ref}.tmp`);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await ctx.credentials.set(ref, JSON.stringify(args.credentials));
        await writeFile(tmp, JSON.stringify({ config: args.config, ref }), { flag: 'wx', mode: 0o600 });
        await rename(tmp, file);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    } });
    source = target;
    config = args.config;
    phase = method === 'migrate' && phase === 'ready' ? 'ready' : 'restart';
    lastWrite = null;
    lastError = failedFile = null;
    return snapshot();
  }
  // A timeout ends the wait, not ownership of an in-flight native write.
  function exclusive(task, ms) {
    busy = true;
    return bounded(task.finally(() => { busy = false; }), ms);
  }
  if (ctx.connection?.fetch?.register) registerManagementRpc(ctx, '/dsh-im-storage', async (method, payload) => {
    try {
      if (method === 'status') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) invalid();
        return { ok: true, value: snapshot() };
      }
      if (busy) throw Error('STORAGE_BUSY');
      return { ok: true, value: await exclusive(run(method, payload), method === 'probe' ? 15000 : method === 'retryStorage' ? 30000 : 120000) };
    } catch (error) {
      if (method === 'retryStorage' && !busy) failure(error);
      const code = safe(error);
      return { ok: false, error: { code, message: code } };
    }
  }, { authority: options.rpcAuthority });
  try {
    const detection = detect().catch(() => {});
    source = await exclusive(Promise.all([connect(), detection]).then(([target]) => target), 30000);
    gate = storageGate(source, { requireMarker: Boolean(config) });
    phase = 'ready';
    const storage = gate.storage;
    for (const method of ['write', 'delete']) {
      const execute = storage[method];
      storage[method] = async (...args) => {
        try {
          await execute(...args);
          lastWrite = new Date().toISOString();
        } catch (error) { failure(error); throw error; }
      };
    }
    return storage;
  } catch (error) {
    phase = 'failed';
    failure(error);
    return null;
  }
}
