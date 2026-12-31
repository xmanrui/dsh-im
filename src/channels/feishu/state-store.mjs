import { deferredStateAccess, normalizeDeferredState } from '../shared/deferred-state.mjs';
import { createSessionRingSupport, normalizePendingTitles, normalizeSessionRings } from '../shared/session-ring-support.mjs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isFeishuMessageId, parseFeishuTopicKey } from './topic-key.mjs';

const EMPTY_STATE = Object.freeze({
  version: 1,
  sessions: {},
  seenMessageIds: [],
  watches: {},
  deferred: {},
  includeArchivedSessions: false,
  topics: {},
  threadAnchors: {},
  mirrors: {},
});

/** One conversation key may watch at most this many sessions. */
export const MAX_WATCHES_PER_KEY = 20;

/** A persisted watch entry: the watched session plus its delivery target. */
function validWatchEntry(value) {
  return value
    && typeof value === 'object'
    && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && typeof value.chatId === 'string' && value.chatId.length > 0;
}

export class StateStore {
  #path;
  #state = structuredClone(EMPTY_STATE);
  #writeQueue = Promise.resolve();
  #deferred = deferredStateAccess(() => this.#state, () => this.#persist());

  #document;

  constructor(path, options) {
    this.#document = channelDocument(options);
    this.#path = path;
    Object.assign(this, createSessionRingSupport({
      state: () => this.#state,
      persist: () => this.#persist(),
    }));
  }

  drain() { return this.#writeQueue; }

  async remove() {
    await this.drain();
    if (this.#document) return this.#document.delete();
    await rm(this.#path, { force: true });
  }

  async load() {
    const remote = await this.#document?.read();
    if (remote === null) {
      await this.#persist();
      return this;
    }
    try {
      const parsed = remote ?? JSON.parse(await readFile(this.#path, 'utf8'));
      this.#state = {
        version: 1,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        seenMessageIds: Array.isArray(parsed.seenMessageIds) ? parsed.seenMessageIds.slice(-1000) : [],
        watches: parsed.watches && typeof parsed.watches === 'object' ? parsed.watches : {},
        deferred: normalizeDeferredState(parsed.deferred),
        includeArchivedSessions: typeof parsed.includeArchivedSessions === 'boolean'
          ? parsed.includeArchivedSessions
          : false,
        topics: parsed.topics && typeof parsed.topics === 'object' ? parsed.topics : {},
        threadAnchors: parsed.threadAnchors && typeof parsed.threadAnchors === 'object'
          && !Array.isArray(parsed.threadAnchors) ? parsed.threadAnchors : {},
        mirrors: parsed.mirrors && typeof parsed.mirrors === 'object' ? parsed.mirrors : {},
        // A state file written before the navigation ring existed loads unchanged.
        ...(Object.keys(normalizeSessionRings(parsed.rings)).length
          ? { rings: normalizeSessionRings(parsed.rings) }
          : {}),
        ...(Object.keys(normalizePendingTitles(parsed.pendingTitles)).length
          ? { pendingTitles: normalizePendingTitles(parsed.pendingTitles) }
          : {}),
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await this.#persist();
    }
    return this;
  }

  deferredEntries() { return this.#deferred.entries(); }
  putDeferred(entry) { return this.#deferred.put(entry); }
  patchDeferred(id, patch) { return this.#deferred.patch(id, patch); }
  removeDeferred(id) { return this.#deferred.remove(id); }

  // ── Mirrors (persisted: open session-sync cards, recovered at startup) ──
  setMirror(sessionId, entry) {
    this.#state.mirrors[sessionId] = entry;
    return this.#persist();
  }

  clearMirror(sessionId) {
    delete this.#state.mirrors[sessionId];
    return this.#persist();
  }

  mirrorEntries() {
    return Object.entries(this.#state.mirrors ?? {});
  }

  sessionFor(key) {
    return this.#state.sessions[key] ?? null;
  }

  async setSession(key, sessionId) {
    this.#state.sessions[key] = sessionId;
    await this.#persist();
  }

  async clearSession(key) {
    delete this.#state.sessions[key];
    delete this.#state.threadAnchors[key];
    await this.#persist();
  }

  async clearSessions() {
    this.#state.sessions = {};
    this.#state.threadAnchors = {};
    await this.#persist();
  }

  hasSeen(messageId) {
    return this.#state.seenMessageIds.includes(messageId);
  }

  async markSeen(messageId) {
    if (this.hasSeen(messageId)) return;
    await this.#persist(messageId);
  }

  snapshot() {
    return structuredClone(this.#state);
  }

  // ── Watches (persisted: surviving restarts) ─────────────────────────────

  watchEntries(key) {
    const list = this.#state.watches[key];
    return Array.isArray(list) ? list.filter(validWatchEntry) : [];
  }

  watchEntry(key, sessionId) {
    return this.watchEntries(key).find((entry) => entry.sessionId === sessionId) ?? null;
  }

  async setWatch(key, entry) {
    const list = this.#state.watches[key] ?? [];
    const index = list.findIndex((existing) => existing.sessionId === entry.sessionId);
    if (index === -1) {
      if (list.length >= MAX_WATCHES_PER_KEY) list.shift();
      list.push(entry);
    } else {
      list[index] = entry;
    }
    this.#state.watches[key] = list;
    await this.#persist();
  }

  async removeWatch(key, sessionId) {
    const list = this.#state.watches[key] ?? [];
    this.#state.watches[key] = list.filter((entry) => entry.sessionId !== sessionId);
    await this.#persist();
  }

  async clearWatches(key) {
    delete this.#state.watches[key];
    await this.#persist();
  }

  /** Every conversation key currently watching the given session. */
  keysWatching(sessionId) {
    return Object.entries(this.#state.watches)
      .filter(([, list]) => Array.isArray(list) && list.some((entry) => validWatchEntry(entry) && entry.sessionId === sessionId))
      .map(([key]) => key);
  }

  /** Unique watched session ids across all keys (restart compensation). */
  watchedSessionIds() {
    const ids = new Set();
    for (const list of Object.values(this.#state.watches)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) if (validWatchEntry(entry)) ids.add(entry.sessionId);
    }
    return [...ids];
  }

  // Native threads keep their original conversation key. Putting these
  // anchors in topics would cause #resolveKey to switch to a managed Session.
  threadAnchorFor(key) {
    const id = this.#state.threadAnchors[key];
    return isFeishuMessageId(id) ? id : null;
  }

  async setThreadAnchor(key, messageId) {
    if (!parseFeishuTopicKey(key)?.threadId || !isFeishuMessageId(messageId)
      || this.#state.threadAnchors[key] === messageId) return;
    this.#state.threadAnchors[key] = messageId;
    await this.#persist();
  }

  // ── Managed Feishu topics (thread_id → root message, persisted) ────────

  topicRootFor(threadId) {
    const entry = this.#state.topics[threadId];
    return entry && typeof entry === 'object'
      && typeof entry.rootMessageId === 'string' && entry.rootMessageId.length > 0
      && typeof entry.chatId === 'string' && entry.chatId.length > 0
      ? { rootMessageId: entry.rootMessageId, chatId: entry.chatId }
      : null;
  }

  async setTopic(threadId, root) {
    const validRoot = root && typeof root === 'object'
      && typeof root.rootMessageId === 'string' && root.rootMessageId.length > 0
      && typeof root.chatId === 'string' && root.chatId.length > 0;
    if (!validRoot) throw new TypeError('Invalid Feishu topic root');
    this.#state.topics[threadId] = {
      rootMessageId: root.rootMessageId,
      chatId: root.chatId,
    };
    await this.#persist();
  }

  // ── Session-list archived policy (per bot) ───────────────────

  includesArchivedSessions() {
    return this.#state.includeArchivedSessions === true;
  }

  async setIncludeArchivedSessions(include) {
    this.#state.includeArchivedSessions = include === true;
    await this.#persist();
  }

  async #persist(messageId) {
    const draft = structuredClone(this.#state);
    const operation = this.#writeQueue.then(async () => {
      const seen = this.#state.seenMessageIds;
      if (messageId !== undefined && seen.includes(messageId)) return;
      draft.seenMessageIds = messageId === undefined ? seen : [...seen, messageId].slice(-1000);
      const snapshot = JSON.stringify(draft, null, 2) + '\n';
      if (this.#document) await this.#document.write(snapshot);
      else {
        await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
        const temporary = `${this.#path}.tmp`;
        await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
        await rename(temporary, this.#path);
      }
      this.#state.seenMessageIds = draft.seenMessageIds;
    });
    this.#writeQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }
}

import { channelDocument } from '../shared/channel-document.mjs';
import { rm } from 'node:fs/promises';
