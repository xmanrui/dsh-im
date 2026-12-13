import { setImmediate as yieldToHost } from 'node:timers/promises';
import { getImHostLanguage } from '../../src/channels/shared/i18n.mjs';
import { sessionEventPages } from '../../src/channels/shared/session-log.mjs';
import { SESSION_CHANNEL_LABELS as CHANNEL_LABELS } from '../../src/channels/shared/session-channel-labels.mjs';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// HarnessClient uses these ids for prompts and steering, independently of
// context enhancement. Read the durable source, never the message's text.
const IM_RPC_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-(?:steer-)?${UUID}$`, 'u');
const LEGACY_SESSION_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-.+`, 'u');

function channelOf(session, event) {
  // A Web-created fork must not acquire a channel just from its parent's
  // messages. Both supported Session implementations expose this boundary.
  const inherited = session.inheritedEventCount;
  if (session.header?.parentSession && !Number.isSafeInteger(inherited)) return null;
  if (Number.isSafeInteger(inherited) && event.seq < inherited) return null;
  if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') return null;
  return IM_RPC_ID.exec(event.data.source.rpcId)?.[1] ?? null;
}

function legacyChannel(session) {
  if (session.header?.parentSession) return null;
  return LEGACY_SESSION_ID.exec(session.id ?? session.sessionId)?.[1] ?? null;
}

export function withSessionChannelPrefix(title, channel, language = getImHostLanguage()) {
  const labels = CHANNEL_LABELS[channel];
  if (!labels || typeof title !== 'string' || !title.trim()) return title;
  // Keep the original title intact, including Unicode graphemes. The Host
  // has already normalized and capped its generated text before this point.
  if (labels.some((label) => title.startsWith(`${label} · `))) return title;
  return `${labels[language === 'en' ? 1 : 0]} · ${title}`;
}

function validTitleData(data) {
  if (typeof data?.title !== 'string' || !data.title.trim()
    || !Array.isArray(data.messageSeqs)) return false;
  if (data.source?.kind === 'user') return data.messageSeqs.length === 0;
  if (!['fallback', 'provider'].includes(data.source?.kind)
    || data.messageSeqs.length === 0
    || data.messageSeqs.some((seq) => !Number.isSafeInteger(seq) || seq < 0)) return false;
  return data.source.kind !== 'provider'
    || (typeof data.source.provider === 'string' && Boolean(data.source.provider));
}

/**
 * Decorate accepted titles without session.rename(): rename pins them as
 * user-owned and supersedes automatic generation. Appending a log-only title
 * with the same source and citations preserves the Host's scheduling and
 * explicit-rename semantics. No provider, prompt, or stored event is changed.
 */
export function installSessionTitlePrefix(ctx, { logger = console } = {}) {
  if (typeof ctx?.on !== 'function' || typeof ctx?.sessions?.get !== 'function'
    || typeof ctx?.sessions?.list !== 'function') {
    throw new TypeError('Session title prefixes require Host sessions and events');
  }
  const pending = new Map();
  const states = new WeakMap();
  let closed = false;

  const current = (session) => !closed && ctx.sessions.get(session.id ?? session.sessionId) === session
    && typeof session.append === 'function';

  const decorate = (session, state) => {
    const channel = state.channel ?? legacyChannel(session);
    if (!channel) return;
    const latest = state.latest;
    if (!validTitleData(latest?.data)) return;
    const title = withSessionChannelPrefix(latest.data.title, channel);
    if (title === latest.data.title) return;
    // There is no await between the latest-title read and this append. A
    // queued old result can therefore never replace a newer/manual title.
    const data = {
      ...structuredClone(latest.data),
      title,
    };
    session.append('session/title', data);
    if (state.latest === latest) state.latest = { data };
  };

  const enqueue = (session, event) => {
    if (closed) return;
    let state = states.get(session);
    if (!state) {
      state = { initialized: false, channel: null, latest: undefined };
      states.set(session, state);
    }
    if (event?.type === 'session/title') state.latest = event;
    if (event?.type === 'user/message') state.channel ??= channelOf(session, event);
    if (pending.has(session)) return;
    // Leave the current append/notification stack before writing another
    // event, so persistence and client projections observe monotonically
    // ordered events. Read the newest title when the microtask runs.
    const task = Promise.resolve().then(async () => {
      if (!current(session)) return;
      // On attach, the first own IM prompt and newest title can be far
      // apart. Yield between cold pages; later notifications carry both
      // values directly. A title arriving during recovery always wins.
      if (!state.initialized) {
        const from = session.inheritedEventCount ?? 0;
        for (const page of sessionEventPages(session, { from })) {
          const first = page.find((entry) => channelOf(session, entry));
          if (first) {
            state.channel = channelOf(session, first);
            break;
          }
          await yieldToHost();
          if (!current(session)) return;
        }
        state.initialized = true;
      }
      if (state.latest === undefined && (state.channel || legacyChannel(session))) {
        for (const page of sessionEventPages(session, { reverse: true })) {
          state.latest = page.findLast((entry) => entry.type === 'session/title');
          if (state.latest) break;
          await yieldToHost();
          if (!current(session)) return;
          if (state.latest) break;
        }
        // null records a completed search in a session with no title yet.
        state.latest ??= null;
      }
      pending.delete(session);
      decorate(session, state);
    }).catch((error) => {
      logger.warn?.('[dsh-im] unable to add Session channel prefix:', error?.message ?? error);
    }).finally(() => {
      if (pending.get(session) === task) pending.delete(session);
    });
    pending.set(session, task);
  };

  const disposeEvent = ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/title'
      || (event?.type === 'user/message' && IM_RPC_ID.test(event.data?.source?.rpcId))) {
      enqueue(session, event);
    }
  }, { global: true });
  const disposeCreated = ctx.on('session/created', enqueue, { global: true });
  const close = () => {
    if (closed) return;
    closed = true;
    disposeEvent?.();
    disposeCreated?.();
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-im: Session title channel prefixes');
  }
  for (const session of ctx.sessions.list()) enqueue(session);
  return Object.freeze({
    close,
    async whenIdle() {
      while (pending.size) await Promise.allSettled([...pending.values()]);
    },
  });
}
