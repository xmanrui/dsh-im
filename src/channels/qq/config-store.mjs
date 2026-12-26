import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { t } from '../shared/i18n.mjs';
import { normalizeQqVoiceSettings } from './voice-settings.mjs';

const EMPTY_DOCUMENT = Object.freeze({ version: 1, bots: Object.freeze([]) });

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function safeBotId(value) {
  const id = cleanString(value);
  return id && /^qq_[a-f0-9]{24}$/.test(id) ? id : null;
}

function safeSecretRef(value) {
  const ref = cleanString(value);
  return ref && /^DSH_QQBOT_APP_SECRET_[A-F0-9]{24}$/.test(ref) ? ref : null;
}

export function deriveQqBotIdentity(appId) {
  const raw = cleanString(appId);
  if (!raw) throw new TypeError('appId is required');
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return {
    botId: `qq_${digest}`,
    secretRef: `DSH_QQBOT_APP_SECRET_${digest.toUpperCase()}`,
  };
}

export function maskQqAppId(appId) {
  const value = cleanString(appId) ?? '';
  if (value.length <= 10) return value ? `${value.slice(0, 3)}•••` : t('QQ机器人');
  return `${value.slice(0, 6)}••••${value.slice(-4)}`;
}

function normalizeBot(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.consumerMode !== undefined && value.consumerMode !== 'standalone'
    && value.consumerMode !== 'external-consumer') return null;
  const appId = cleanString(value.appId);
  const ownerUserOpenid = cleanString(value.ownerUserOpenid);
  const botId = safeBotId(value.botId);
  const secretRef = safeSecretRef(value.secretRef);
  if (!appId || !ownerUserOpenid || !botId || !secretRef) return null;
  const derived = deriveQqBotIdentity(appId);
  if (derived.botId !== botId || derived.secretRef !== secretRef) return null;
  return Object.freeze({
    botId,
    consumerMode: value.consumerMode ?? 'standalone',
    appId,
    secretRef,
    ownerUserOpenid,
    createdAt: cleanString(value.createdAt) ?? new Date().toISOString(),
    connectedAt: cleanString(value.connectedAt),
    ...(value.voice ? { voice: Object.freeze(normalizeQqVoiceSettings(value.voice)) } : {}),
  });
}

// A v1 reader drops consumerMode and starts a standalone bridge for every
// account. Keep standalone files backward compatible, but make older readers
// reject the entire document whenever any account has opted into exclusivity.
function botDocument(bots) {
  const version = bots.some((bot) => bot.consumerMode === 'external-consumer') ? 2 : 1;
  return Object.freeze({ version, bots: Object.freeze(bots) });
}

function normalizeDocument(value) {
  if (!value || ![1, 2].includes(value.version) || !Array.isArray(value.bots)) return null;
  if (value.version === 2 && value.bots.some((bot) => bot?.consumerMode === undefined)) return null;
  const bots = value.bots.map(normalizeBot);
  if (bots.some((bot) => bot === null)) return null;
  const ids = new Set();
  const appIds = new Set();
  const refs = new Set();
  for (const bot of bots) {
    if (ids.has(bot.botId) || appIds.has(bot.appId) || refs.has(bot.secretRef)) return null;
    ids.add(bot.botId);
    appIds.add(bot.appId);
    refs.add(bot.secretRef);
  }
  return botDocument(bots);
}

export class QqConfigStore {
  #path;
  #value = EMPTY_DOCUMENT;
  #writeQueue = Promise.resolve();

  constructor(path) {
    this.#path = path;
  }

  async load() {
    try {
      const normalized = normalizeDocument(JSON.parse(await readFile(this.#path, 'utf8')));
      if (!normalized) throw new Error('dsh-im QQ config contains invalid bot data');
      this.#value = normalized;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.#value = EMPTY_DOCUMENT;
    }
    return this;
  }

  list() {
    return structuredClone(this.#value.bots);
  }

  get(botId) {
    const bot = this.#value.bots.find((candidate) => candidate.botId === botId);
    return bot ? structuredClone(bot) : null;
  }

  getByAppId(appId) {
    const bot = this.#value.bots.find((candidate) => candidate.appId === appId);
    return bot ? structuredClone(bot) : null;
  }

  async save(value) {
    const normalized = normalizeBot(value);
    if (!normalized) throw new Error('Refusing to persist incomplete QQ bot data');
    const preserveMode = value.consumerMode === undefined;
    return this.#mutate((bots) => {
      const appCollision = bots.find(
        (bot) => bot.appId === normalized.appId && bot.botId !== normalized.botId,
      );
      const refCollision = bots.find(
        (bot) => bot.secretRef === normalized.secretRef && bot.botId !== normalized.botId,
      );
      if (appCollision || refCollision) throw new Error('Duplicate QQ bot identity');
      const index = bots.findIndex((bot) => bot.botId === normalized.botId);
      // Credential and QR rebinds replace the connection details only.
      const previous = bots[index];
      const saved = Object.freeze({
        ...normalized,
        ...(preserveMode && previous ? { consumerMode: previous.consumerMode } : {}),
        ...(previous?.voice && !normalized.voice ? { voice: previous.voice } : {}),
      });
      if (index === -1) bots.push(saved);
      else bots[index] = saved;
      return structuredClone(saved);
    });
  }

  async remove(botId) {
    if (!safeBotId(botId)) throw new TypeError('Invalid QQ bot id');
    return this.#mutate((bots) => {
      const index = bots.findIndex((bot) => bot.botId === botId);
      if (index === -1) return null;
      const [removed] = bots.splice(index, 1);
      return structuredClone(removed);
    });
  }

  async clear() {
    const operation = this.#writeQueue.then(async () => {
      try {
        await unlink(this.#path);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      this.#value = EMPTY_DOCUMENT;
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }

  async #mutate(mutator) {
    let result;
    const operation = this.#writeQueue.then(async () => {
      const bots = [...this.#value.bots];
      result = mutator(bots);
      const document = botDocument(bots);
      await this.#write(document);
      this.#value = document;
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    await operation;
    return result;
  }

  async #write(document) {
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(temporary, this.#path);
  }
}
