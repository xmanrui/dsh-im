import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { registerManagementRpc } from '../management-rpc.mjs';
import { createOpenDALRuntime } from './opendal-runtime.mjs';
import { openStorage, testConnection } from './storage-service.mjs';
import { checkTarget, storageGate, switchStorage } from './storage-migration.mjs';

const codes = new Set(['STORAGE_INCOMPLETE', 'STORAGE_CONFLICT', 'STORAGE_VERIFY_FAILED',
  'STORAGE_CONFIG_INVALID', 'STORAGE_PRIVATE_FIELD', 'STORAGE_FROZEN', 'STORAGE_DEPLOYED',
  'STORAGE_BUSY', 'STORAGE_PROBE_FAILED', 'OPENDAL_NPM_UNAVAILABLE', 'OPENDAL_VERSION']);
function safe(error) {
  return codes.has(error?.message) ? error.message : 'STORAGE_UNAVAILABLE';
}
function invalid() { throw Error('STORAGE_CONFIG_INVALID'); }
function parse(raw) {
  try { return JSON.parse(raw); } catch { invalid(); }
}

export async function startStorage(ctx, options, { storageEnv: env = process.env, storageRuntime } = {}) {
  const root = resolve(options.dshHome ?? env.DSH_HOME ?? join(homedir(), '.dsh'));
  const dir = join(root, 'integrations', 'dsh-im');
  const file = join(dir, 'storage.json');
  const runtime = storageRuntime ?? createOpenDALRuntime({ root: join(dir, 'opendal'), env });
  const deployed = env.DSH_IM_STORAGE_CONFIG !== undefined;
  let config, source;
  try {
    const raw = deployed ? null : await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (deployed || raw !== null) {
      const saved = deployed ? { config: parse(env.DSH_IM_STORAGE_CONFIG) } : parse(raw);
      if (!saved?.config) invalid();
      if (!deployed) {
        if (typeof saved.ref !== 'string') invalid();
        const legacy = /^dsh-im-storage-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(saved.ref);
        if (legacy) saved.ref = `DSH_IM_STORAGE_${legacy[1].replaceAll('-', '')}`;
        if (!/^DSH_IM_STORAGE_[a-f0-9]{32}$/.test(saved.ref)) invalid();
      }
      config = saved.config;
      const credentials = deployed ? { accessKeyId: env.DSH_IM_STORAGE_ACCESS_KEY_ID,
        secretAccessKey: env.DSH_IM_STORAGE_SECRET_ACCESS_KEY } : parse((await ctx.credentials.resolve(saved.ref))?.value);
      source = await openStorage({ root, runtime, config, credentials });
      await checkTarget(source);
    } else source = await openStorage({ root });
  } catch (error) { throw Error(safe(error)); }
  const gate = storageGate(source, { requireMarker: Boolean(config) });
  let busy = false;
  function snapshot() { return { mode: config ? 'remote' : 'local', config: config ?? null, deployed }; }
  async function run(method, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid();
    if (method === 'status' || method === 'install') {
      if (Object.keys(payload).length) invalid();
      if (method === 'install') await runtime.install();
      const { ready, preinstalled } = await runtime.detect();
      return { ...snapshot(), runtime: { ready, preinstalled, version: '0.50.0' } };
    }
    if (!['probe', 'migrate', 'attach'].includes(method) || Object.keys(payload).length !== 2 ||
        !payload.config || !payload.credentials) invalid();
    const args = { root, runtime, config: payload.config, credentials: payload.credentials };
    if (method === 'probe') {
      await testConnection(args);
      return { connected: true };
    }
    if (deployed) throw Error('STORAGE_DEPLOYED');
    const target = await openStorage(args);
    const { provider, bucket, endpoint, region, prefix } = args.config;
    const destination = JSON.stringify([provider, bucket, new URL(endpoint).origin, region, prefix]);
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
    return snapshot();
  }
  if (ctx.connection?.fetch?.register) registerManagementRpc(ctx, '/dsh-im-storage', async (method, payload) => {
    if (busy) return { ok: false, error: { code: 'STORAGE_BUSY', message: 'STORAGE_BUSY' } };
    busy = true;
    try { return { ok: true, value: await run(method, payload) }; }
    catch (error) {
      const code = safe(error);
      return { ok: false, error: { code, message: code } };
    } finally { busy = false; }
  }, { authority: options.rpcAuthority });
  return gate.storage;
}
