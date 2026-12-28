function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkFields(value) {
  if (!value || typeof value !== 'object') return;
  for (const [name, child] of Object.entries(value)) {
    if (/(secret|password|passwd|token|tokens|credential|credentials|apikey|privatekey|authorization|cookie)$/i.test(name.replace(/[-_]/g, ''))) {
      throw Error('STORAGE_PRIVATE_FIELD');
    }
    checkFields(child);
  }
}

export function parseChannelDocument(key, text) {
  let value;
  try { value = JSON.parse(text); } catch { throw Error('STORAGE_DOCUMENT_INVALID'); }
  if (!record(value)) throw Error('STORAGE_DOCUMENT_INVALID');
  if (key.endsWith('/state.json')) {
    if ((value.version !== undefined && value.version !== 1) || !record(value.sessions)
      || !Object.values(value.sessions).every(id => typeof id === 'string' && id.length)
      || (value.seenMessageIds !== undefined && (!Array.isArray(value.seenMessageIds)
        || !value.seenMessageIds.every(id => typeof id === 'string')))) throw Error('STORAGE_STATE_INVALID');
  }
  checkFields(value);
  return value;
}

export function channelDocuments(storage, channel) {
  const options = suffix => storage ? { storage, key: `dsh-${channel}/${suffix}` } : undefined;
  return {
    config: options('config.json'),
    workspaces: options('workspaces.json'),
    state: id => options(id === null ? 'state.json' : `${channel === 'weixin' ? 'accounts' : 'bots'}/${id}/state.json`),
  };
}

export function channelDocument({ storage, key } = {}) {
  if (!storage) return null;
  let loaded = false;
  return {
    async read() {
      loaded = false;
      const text = await storage.read(key);
      const value = text === null ? null : parseChannelDocument(key, text);
      loaded = true;
      return value;
    },
    async write(text) {
      if (!loaded) throw Error('STORAGE_NOT_LOADED');
      parseChannelDocument(key, text);
      await storage.write(key, text);
    },
    async delete() {
      if (!loaded) throw Error('STORAGE_NOT_LOADED');
      await storage.delete(key);
      loaded = false;
    },
  };
}
