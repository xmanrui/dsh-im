import { randomUUID, createHash } from 'node:crypto';
import { parseChannelDocument } from '../../src/channels/shared/channel-document.mjs';

export function storageGate(initial, { requireMarker = false } = {}) {
  let current = initial;
  let frozen = false;
  const pending = new Set();
  function enqueue(job) {
    if (frozen) return Promise.reject(Error('STORAGE_FROZEN'));
    const op = Promise.resolve().then(job);
    pending.add(op);
    const done = () => pending.delete(op);
    op.then(done, done);
    return op;
  }
  let tail = Promise.resolve();
  function mutate(key, text) {
    if (frozen) return Promise.reject(Error('STORAGE_FROZEN'));
    const previous = tail;
    const operation = enqueue(() => previous.then(() => updateDocument(current, key, text, requireMarker)));
    tail = operation.catch(() => {});
    return operation;
  }
  return {
    enqueue,
    storage: {
      read: key => current.read(key),
      list: prefix => current.list(prefix),
      write: (key, text) => mutate(key, text),
      delete: key => mutate(key, null),
    },
    async switchTo(target, job, { freezeUntilRestart = false } = {}) {
      if (frozen) throw Error('STORAGE_FROZEN');
      frozen = true;
      let committed = false;
      try {
        const results = await Promise.allSettled([...pending]);
        const failure = results.find(r => r.status === 'rejected');
        if (failure) throw failure.reason;
        await job(current);
        if (!freezeUntilRestart) {
          current = target;
          requireMarker = true;
        }
        committed = true;
      } finally { frozen = committed && freezeUntilRestart; }
    },
  };
}

function sharedText(key, raw) {
  if (key.startsWith('dsh-weixin/') && key.endsWith('/state.json')) {
    const obj = JSON.parse(raw);
    const allowed = ['version', 'sessions', 'seenMessageIds', 'rings', 'pendingTitles'];
    if (Object.keys(obj).some(k => !allowed.includes(k))) {
      raw = JSON.stringify(Object.fromEntries(Object.entries(obj).filter(([k]) => allowed.includes(k))));
    }
  }
  const parsed = parseChannelDocument(key, raw);
  JSON.stringify(parsed, (field, value) => {
    if (/(accesskey(id)?|secretkey|keysecret|secretid|passphrase|signingkey|authkey|encryptionkey|apikeyid)$/i.test(field.replace(/[-_]/g, ''))) throw Error('STORAGE_PRIVATE_FIELD');
    return value;
  });
  return raw;
}

const marker = 'migration.json';
const digest = text => createHash('sha256').update(text).digest('hex');
async function record(storage, state, name = marker) {
  const raw = JSON.stringify(state);
  await storage.migration.write(name, raw);
  if (await storage.migration.read(name) !== raw) throw Error('STORAGE_VERIFY_FAILED');
}

function decode(raw, error) {
  try {
    const state = JSON.parse(raw);
    if ([2, 3].includes(state?.version) && typeof state.id === 'string' && state.id && Array.isArray(state.files)
      && state.manifest === digest(JSON.stringify(state.files))) return state;
  } catch {}
  throw Error(error);
}

function withFiles(state, files) {
  files.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { ...state, files, manifest: digest(JSON.stringify(files)) };
}

async function updateDocument(storage, key, text, requireMarker) {
  const raw = await storage.migration?.read(marker);
  const state = raw == null && !requireMarker ? null : decode(raw, 'STORAGE_INCOMPLETE');
  if (state && (state.phase !== 'complete' || state.version !== 3)) throw Error('STORAGE_INCOMPLETE');
  if (text === null) await storage.delete(key);
  else {
    if (state) text = sharedText(key, text);
    await storage.write(key, text);
  }
}

async function inventory(target, keys, complete) {
  if (typeof target.inventory !== 'function') throw Error('STORAGE_INVENTORY_REQUIRED');
  const objects = await target.inventory();
  if (!Array.isArray(objects)) throw Error('STORAGE_INVENTORY_INVALID');
  const metadata = await target.migration.list();
  const allowed = new Set(keys);
  for (const name of metadata) {
    if (name !== marker && !(complete && /^outgoing-[0-9a-f-]{36}\.json$/.test(name))) throw Error('STORAGE_CONFLICT');
    allowed.add(`.migration/${name}`);
  }
  if (objects.length !== allowed.size || objects.some(k => !allowed.delete(k))) {
    throw Error('STORAGE_CONFLICT');
  }
  return metadata.includes(marker);
}

async function verify(target, state) {
  const keys = (await target.list()).sort();
  if (!await inventory(target, keys, true)) throw Error('STORAGE_VERIFY_FAILED');
  const exact = state.version === 2;
  for (const [i, key] of keys.entries()) {
    const text = await target.read(key);
    const file = state.files[i];
    if (text === null || (exact && (file?.key !== key || file.hash !== digest(text)))) {
      throw Object.assign(Error('STORAGE_VERIFY_FAILED'), { file: key });
    }
    try {
      if (sharedText(key, text) !== text) throw Error('STORAGE_PRIVATE_FIELD');
    } catch (error) {
      throw Object.assign(Error(error.message === 'STORAGE_PRIVATE_FIELD' ? error.message : 'STORAGE_VERIFY_FAILED'), { file: key });
    }
  }
  if (exact && keys.length !== state.files.length) throw Object.assign(Error('STORAGE_VERIFY_FAILED'), { file: state.files[keys.length]?.key });
  return keys.length;
}

export async function checkTarget(target) {
  const state = decode(await target.migration.read(marker), 'STORAGE_INCOMPLETE');
  if (state.phase !== 'complete') throw Error('STORAGE_INCOMPLETE');
  await verify(target, state);
  if (state.version === 2) await record(target, { ...state, version: 3 });
}

export async function inspectTarget(source, target, destination) {
  const raw = await target.migration.read(marker);
  if (raw === null) {
    if ((await target.inventory()).length) return { kind: 'unknown' };
    return { kind: source ? 'empty' : 'offline' };
  }
  try {
    const state = decode(raw, 'STORAGE_CONFLICT');
    if (state.phase === 'complete') {
      const documents = await verify(target, state);
      return { kind: 'existing', documents };
    }
    if (state.phase !== 'copying' || !source || !/^[a-f0-9-]{36}$/.test(state.id) ||
        state.destination !== digest(destination) || await source.migration.read(`outgoing-${state.id}.json`) !== raw) {
      return { kind: 'incomplete' };
    }
    const existing = await target.list();
    if (!await inventory(target, existing, false)) return { kind: 'incomplete' };
    const keys = (await source.list()).sort();
    if (keys.length !== state.files.length || existing.some(key => !keys.includes(key))) return { kind: 'incomplete' };
    for (const [i, key] of keys.entries()) {
      const text = sharedText(key, await source.read(key));
      if (state.files[i]?.key !== key || state.files[i].hash !== digest(text) ||
          (existing.includes(key) && await target.read(key) !== text)) return { kind: 'incomplete' };
    }
    return { kind: 'resume' };
  } catch (error) {
    if (error.message === 'STORAGE_CONFLICT') return { kind: 'unknown' };
    throw error;
  }
}

async function copy(source, target, destination) {
  const existing = await target.list();
  const raw = await target.migration.read(marker);
  const previous = raw === null ? null : decode(raw, 'STORAGE_CONFLICT');
  const marked = await inventory(target, existing, false);
  if (source === target || marked !== Boolean(previous) || (previous ? previous.phase !== 'copying' : existing.length)) {
    throw Error('STORAGE_CONFLICT');
  }
  if (await source.migration.read(marker) !== null) await checkTarget(source);
  const files = new Map();
  for (const key of await source.list()) files.set(key, sharedText(key, await source.read(key)));
  const id = previous?.id ?? randomUUID();
  const receipt = `outgoing-${id}.json`;
  const state = withFiles({ version: 2, id, phase: 'copying', destination: digest(destination) },
    [...files].map(([key, text]) => ({ key, hash: digest(text) })));
  if (previous) {
    if (JSON.stringify(state) !== raw || await source.migration.read(receipt) !== raw) throw Error('STORAGE_CONFLICT');
    for (const key of existing) {
      if (!files.has(key) || await target.read(key) !== files.get(key)) throw Error('STORAGE_CONFLICT');
    }
  } else {
    await record(source, state, receipt);
    await record(target, state);
  }
  for (const [key, text] of files) {
    if (!existing.includes(key)) await target.write(key, text);
    if (await target.read(key) !== text) throw Error('STORAGE_VERIFY_FAILED');
  }
  await verify(target, state);
  await record(target, { ...state, version: 3, phase: 'complete' });
}

export function switchStorage({ source, target, destination = '', gate, activate, rollback, attach = false }) {
  return gate.switchTo(target, async current => {
    if (typeof activate !== 'function' || typeof attach !== 'boolean') throw Error('STORAGE_CONFIG_INVALID');
    if (attach) await checkTarget(target);
    else {
      if (source !== current) throw Error('STORAGE_CONFLICT');
      await copy(source, target, destination);
    }
    try { await activate(target); }
    catch (error) {
      try { await rollback?.(current); }
      catch (failure) { throw new AggregateError([error, failure], 'STORAGE_ROLLBACK_FAILED'); }
      throw error;
    }
  }, { freezeUntilRestart: attach });
}
