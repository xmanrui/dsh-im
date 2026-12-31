import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const channel = /^dsh-(dingtalk|discord|email|feishu|imessage|matrix|office|qq|slack|telegram|wecom|wecom-app|weixin|whatsapp)$/;
const segment = /^[a-zA-Z0-9_@+-][a-zA-Z0-9_@+.-]*$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function directory(prefix) {
  if (prefix === '') return true;
  if (typeof prefix !== 'string' || !prefix.endsWith('/')) return false;
  const parts = prefix.slice(0, -1).split('/');
  const [name, group, id] = parts;
  if (!channel.test(name)) return false;
  if (parts.length === 1) return true;
  if (group !== 'bots' && !(name === 'dsh-weixin' && group === 'accounts')) return false;
  return parts.length === 2 || (parts.length === 3 && segment.test(id) && !id.endsWith('.'));
}

function documentKey(key) {
  if (typeof key !== 'string') return false;
  const parts = key.split('/');
  if (parts.length === 2) return channel.test(parts[0]) && ['config.json', 'state.json', 'workspaces.json'].includes(parts[1]);
  return parts.length === 4 && parts[3] === 'state.json' && directory(key.slice(0, -10));
}

function scoped(backend, base = '') {
  const valid = base ? key => typeof key === 'string' && /^[a-zA-Z0-9_-]+\.json$/.test(key) : documentKey;
  function path(key) {
    if (!valid(key)) throw Error('STORAGE_KEY_INVALID');
    return base + key;
  }
  return {
    async read(key) { return backend.read(path(key)); },
    async write(key, text) {
      if (typeof text !== 'string') throw Error('STORAGE_TEXT_INVALID');
      await backend.write(path(key), Buffer.from(text));
    },
    async delete(key) { await backend.delete(path(key)); },
    async list(prefix = '') {
      if (base ? prefix !== '' : !directory(prefix)) throw Error('STORAGE_PREFIX_INVALID');
      const keys = await backend.list(base + prefix);
      return keys.filter(k => k.startsWith(base + prefix)).map(k => k.slice(base.length)).filter(valid).sort();
    },
  };
}

function storage(backend) {
  return {
    ...scoped(backend), migration: scoped(backend, '.migration/'), probe: scoped(backend, '.probe/'),
    inventory: async () => (await backend.list('', true)).sort(),
  };
}

async function inspect(path) {
  try { return await lstat(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function createLocalStorage(root) {
  async function locate(key, create = false) {
    let dir = root;
    const parts = key.split('/');
    const name = parts.pop();
    for (let i = 0; i <= parts.length; i++) {
      if (i) dir = join(dir, parts[i - 1]);
      if (create) {
        try { await mkdir(dir, { mode: 0o700 }); } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      const info = await inspect(dir);
      if (!info && !create) return null;
      if (!info?.isDirectory()) throw Error('STORAGE_UNSAFE_DIRECTORY');
    }
    if (!name) return dir;
    const file = join(dir, name);
    const info = await inspect(file);
    if (info && !info.isFile()) throw Error('STORAGE_UNSAFE_FILE');
    return info || create ? file : null;
  }

  async function list(prefix, inventory = false) {
    const dir = await locate(prefix);
    if (!dir) return [];
    const keys = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      if (entry.isFile()) keys.push(key);
      else if (entry.isDirectory()) {
        if (inventory || directory(key + '/')) keys.push(...await list(key + '/', inventory));
      } else if (inventory) throw Error('STORAGE_UNSAFE_FILE');
    }
    return keys;
  }

  return storage({
    list,
    async read(key) {
      const path = await locate(key);
      if (!path) return null;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return decoder.decode(await file.readFile()); } finally { await file.close(); }
    },
    async write(key, bytes) {
      const path = await locate(key, true);
      const temp = `${path}.${randomUUID()}.tmp`;
      const file = await open(temp, 'wx', 0o600);
      try {
        try { await file.writeFile(bytes); } finally { await file.close(); }
        await rename(temp, path);
      } catch (error) {
        await unlink(temp);
        throw error;
      }
    },
    async delete(key) {
      const path = await locate(key);
      if (path) await unlink(path);
    },
  });
}

export function createOperatorStorage(operator, prefix) {
  if (typeof prefix !== 'string' || !prefix.split('/').every(part => segment.test(part) && !part.endsWith('.'))) {
    throw Error('STORAGE_CONFIG_INVALID');
  }
  const base = prefix + '/';
  async function list(dir) {
    try {
      const cursor = await operator.lister(base + dir, { recursive: true });
      const keys = [];
      for (;;) {
        const entry = await cursor.next();
        if (entry === null) return keys;
        const path = entry.path();
        if (path.startsWith(base + dir)) keys.push(path.slice(base.length));
      }
    } catch { throw Error('STORAGE_LIST_FAILED'); }
  }
  return storage({
    list,
    async read(key) {
      try {
        const bytes = await operator.read(base + key);
        if (!(bytes instanceof Uint8Array)) throw Error('STORAGE_BYTES_INVALID');
        return decoder.decode(bytes);
      } catch (error) {
        // The native binding exposes the OpenDAL kind in the message, not code.
        const missing = error?.code === 'NotFound' || (error?.code === 'GenericFailure' && /^NotFound \(permanent\) at read,/.test(error.message));
        if (missing && !/NoSuchBucket|BucketNotFound/.test(error.message)) {
          const siblings = await list(key.slice(0, key.lastIndexOf('/') + 1));
          if (!siblings.includes(key)) return null;
        }
        throw Error('STORAGE_READ_FAILED');
      }
    },
    async write(key, bytes) {
      try { await operator.write(base + key, bytes); } catch { throw Error('STORAGE_WRITE_FAILED'); }
    },
    async delete(key) {
      try { await operator.delete(base + key); } catch { throw Error('STORAGE_DELETE_FAILED'); }
    },
  });
}
