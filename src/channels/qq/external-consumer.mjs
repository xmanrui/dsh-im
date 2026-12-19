function refusal(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

function normalizeTimestamp(value) {
  let milliseconds;
  if (typeof value === 'number') {
    milliseconds = value;
  } else if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      milliseconds = Number(trimmed);
    } else {
      const parsed = new Date(trimmed);
      if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= 0) throw refusal('invalid-inbound');
      return parsed;
    }
  }
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw refusal('invalid-inbound');
  if (milliseconds < 1e12) milliseconds *= 1000;
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) throw refusal('invalid-inbound');
  return date;
}

export function normalizeExternalText(event, { botId, appId, fingerprint } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw refusal('invalid-inbound');
  if (event.kind !== 'c2c' && event.kind !== 'group') return null;
  if (event.senderIsBot === true || event.author?.isBot === true || event.author?.bot === true) return null;
  const actorId = identifier(event.senderId ?? event.author?.id ?? event.author?.member_openid);
  const messageId = identifier(event.messageId ?? event.id);
  const groupOpenid = identifier(event.groupOpenid ?? event.group_openid);
  if (!identifier(botId) || !identifier(appId) || !/^[a-f0-9]{64}$/.test(fingerprint ?? ''))
    throw refusal('invalid-inbound');
  if (!actorId || !messageId) throw refusal('invalid-inbound');
  const conversationId = event.kind === 'group' ? groupOpenid : actorId;
  if (!conversationId) throw refusal('invalid-inbound');
  if (event.mentions !== undefined && (!Array.isArray(event.mentions) || event.mentions.length > 100))
    throw refusal('invalid-inbound');
  const rawMentions = event.mentions ?? [];
  for (const mention of rawMentions) {
    if (!mention || typeof mention !== 'object') throw refusal('invalid-inbound');
  }
  const content = typeof event.content === 'string' ? event.content : '';
  if (!content.trim() || content.length > 16000) throw refusal('invalid-inbound');
  const rawContent = typeof event.raw?.content === 'string' ? event.raw.content : '';
  const selfMentionIds = new Set();
  for (const mention of rawMentions) {
    if (mention.is_you !== true) continue;
    for (const id of [mention.id, mention.member_openid, mention.user_openid]) {
      if (identifier(id)) selfMentionIds.add(id);
    }
  }
  const mentionedAccount = event.kind === 'group' && (
    event.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
    || rawMentions.some((mention) => mention.is_you === true)
    || [...`${content}\n${rawContent}`.matchAll(/<@!?([^<>\s]+)>/gu)]
      .some((match) => match[1] === appId || selfMentionIds.has(match[1]))
  );
  const mentions = Object.freeze(rawMentions.map((mention) => {
    const id = identifier(mention.id ?? mention.member_openid ?? mention.user_openid);
    if (!id) throw refusal('invalid-inbound');
    const key = identifier(mention.key);
    const name = identifier(mention.nickname ?? mention.username ?? mention.name);
    return Object.freeze({
      id,
      ...(key ? { key } : {}),
      ...(name ? { name } : {}),
    });
  }));
  const timestamp = normalizeTimestamp(event.timestamp);
  const actorName = identifier(event.senderName ?? event.author?.name ?? event.author?.username);
  const route = Object.freeze({
    messageId,
    conversationId,
    actorId,
    scope: event.kind === 'group' ? 'group' : 'c2c',
  });
  return Object.freeze({
    version: 1,
    channel: 'qq',
    botId,
    fingerprint,
    eventId: messageId,
    messageId,
    actor: Object.freeze({
      kind: 'user',
      id: actorId,
      ...(actorName ? { name: actorName } : {}),
    }),
    conversation: Object.freeze({
      kind: event.kind === 'group' ? 'group' : 'dm',
      id: conversationId,
    }),
    mentions,
    mentionedAccount,
    at: timestamp.toISOString(),
    text: content,
    reply: route,
    replay: Object.freeze({ kind: 'provider-redelivery', resumeCursor: false, gapPossible: true }),
  });
}

export class ExclusiveInboundConsumers {
  #entries = new Map();

  register(botId, { fingerprint, onEvent, signal }) {
    if (this.#entries.has(botId)) throw refusal('consumer-conflict');
    if (!/^[a-f0-9]{64}$/.test(fingerprint ?? '') || typeof onEvent !== 'function')
      throw refusal('bad-request');
    signal?.throwIfAborted();
    const controller = new AbortController();
    const entry = { fingerprint, onEvent, controller, dispose: undefined };
    const dispose = () => {
      if (this.#entries.get(botId) === entry) this.#entries.delete(botId);
      controller.abort(refusal('consumer-unavailable'));
      signal?.removeEventListener('abort', dispose);
    };
    entry.dispose = dispose;
    this.#entries.set(botId, entry);
    signal?.addEventListener('abort', dispose, { once: true });
    return dispose;
  }

  async accept(botId, evidence, signal) {
    const entry = this.#entries.get(botId);
    if (!entry) throw refusal('consumer-unavailable');
    if (entry.fingerprint !== evidence.fingerprint) throw refusal('account-changed');
    const deliverySignal = signal
      ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
    deliverySignal.throwIfAborted();
    let abort;
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(deliverySignal.reason);
      deliverySignal.addEventListener('abort', abort, { once: true });
      if (deliverySignal.aborted) abort();
    });
    let result;
    try {
      result = await Promise.race([entry.onEvent(evidence, { signal: deliverySignal }), interrupted]);
    } finally {
      deliverySignal.removeEventListener('abort', abort);
    }
    deliverySignal.throwIfAborted();
    if (this.#entries.get(botId) !== entry) throw refusal('consumer-unavailable');
    if (result?.accepted !== true) throw refusal('ingress-not-accepted');
    return { accepted: true };
  }

  signalFor(botId, fingerprint) {
    const entry = this.#entries.get(botId);
    if (!entry) throw refusal('consumer-unavailable');
    if (entry.fingerprint !== fingerprint) throw refusal('account-changed');
    return entry.controller.signal;
  }

  remove(botId) {
    const entry = this.#entries.get(botId);
    entry?.dispose();
  }

  close() {
    for (const botId of this.#entries.keys()) this.remove(botId);
  }
}
