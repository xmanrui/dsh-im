import {
  atConnectionStage,
  createConnectionDiagnostics,
  extractConnectionEvidence,
} from '../shared/connection-error.mjs';
import { splitMessageText } from '../shared/editable-message-stream.mjs';
import { fetchFileStream } from '../shared/file-download.mjs';
import { fetchImageBuffer } from '../shared/image-prompt.mjs';
import { chunkMarkdownText } from '../shared/markdown-chunks.mjs';
import { createTextDeliveryBlock } from '../shared/semantic/delivery.mjs';
import {
  createTuituiClient,
  parseTuituiCredential,
} from './tuitui-api.mjs';
import { createTuituiBridgeStatus, TuituiHarnessBridge } from './tuitui-bridge.mjs';

/**
 * Tuitui has no documented per-message character cap and no visible truncation
 * marker, so chunks stay well under any plausible limit while Markdown
 * structure survives where possible.
 */
const TUITUI_MESSAGE_LIMIT = 4_000;
const CARD_CACHE_LIMIT = 200;

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function providerIds(result) {
  const msgid = cleanString(result?.msgid)
    ?? cleanString(result?.msgids?.[0]?.msgid);
  return msgid ? { providerMessageIds: [msgid] } : {};
}

/**
 * Tuitui attachment targets.
 *
 * `uid`/`account`/`groupId` are everything the SDK needs; `messageId` is carried
 * only so a text answer can quote the message it answers. Targets must stay
 * structured-cloneable: the bridge persists the connection-test target.
 */
function messageTarget(kind, { uid, account, groupId, messageId }) {
  return {
    kind,
    ...(uid ? { uid } : {}),
    ...(account ? { account } : {}),
    ...(groupId ? { groupId } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

/** Edit/reaction/recall accept only an account or a group, never a bare uid. */
function editableTarget(kind, { account, groupId }) {
  if (kind === 'group') return groupId ? { groupId } : null;
  return account ? { account } : null;
}

function mediaSource(media, { fetchImpl }) {
  const url = httpsUrl(media?.url);
  if (!url) return null;
  const mediaType = typeof media.mimeType === 'string' && media.mimeType
    ? media.mimeType.toLowerCase() : 'application/octet-stream';
  const name = cleanString(media.name) ?? undefined;
  if (mediaType.startsWith('image/')) {
    return {
      image: {
        ...(name ? { name } : {}),
        mediaType,
        load: (options) => fetchImageBuffer(url, { ...options, fetchImpl }),
      },
    };
  }
  return {
    file: {
      name: name ?? cleanString(media.fileId) ?? 'tuitui-file',
      mediaType,
      load: ({ signal } = {}) => fetchFileStream(url, { fetchImpl, signal }),
    },
  };
}

function replyReference(data, renderText) {
  const reference = data?.ref;
  if (!reference || typeof reference !== 'object') return undefined;
  const messageId = cleanString(reference.msgid);
  if (!messageId) return undefined;
  const referenceMedia = Array.isArray(reference.images) ? reference.images : [];
  const content = typeof renderText === 'function' ? renderText(reference) : reference.text ?? '';
  return {
    messageId,
    ...(cleanString(reference.uid) ? { authorId: cleanString(reference.uid) } : {}),
    ...(cleanString(reference.user_name) ?? cleanString(reference.user_account)
      ? { authorName: cleanString(reference.user_name) ?? cleanString(reference.user_account) }
      : {}),
    content: content || '',
    attachments: [
      ...referenceMedia.filter((item) => httpsUrl(item)).map(() => ({ kind: 'image' })),
      ...(reference.file ? [{ kind: 'file' }] : []),
    ],
  };
}

/**
 * Map one SDK event body onto the shape the shared bridge consumes.
 *
 * Group messages carry `at_me`; without it the message is delivered to the
 * bridge as un-addressed and the bridge drops it without a denial reply — the
 * access policy must never answer a message the bot was not asked about.
 *
 * Attachment URLs stay lazy: nothing is downloaded here, so the access check
 * and the `at_me` gate always run before a single byte leaves the network.
 */
export function normalizeTuituiEvent(body, {
  media = [],
  renderText,
  fetchImpl = fetch,
} = {}) {
  const event = body?.event;
  if (event !== 'single_chat' && event !== 'group_chat') return null;
  const data = body.data && typeof body.data === 'object' ? body.data : null;
  const senderId = cleanString(body.uid);
  const messageId = cleanString(data?.msgid) ?? cleanString(body.event_id);
  if (!data || !senderId || !messageId) return null;
  const group = event === 'group_chat';
  const groupId = cleanString(body.group_id) ?? cleanString(data.group_id);
  if (group && !groupId) return null;
  const account = cleanString(body.user_account);
  const images = [];
  const files = [];
  for (const item of Array.isArray(media) ? media : []) {
    const source = mediaSource(item, { fetchImpl });
    if (source?.image) images.push(source.image);
    else if (source?.file) files.push(source.file);
  }
  const content = typeof renderText === 'function' ? renderText(data) : data.text ?? '';
  const replyTo = replyReference(data, renderText);
  const reactionTarget = editableTarget(group ? 'group' : 'direct', { account, groupId });
  const reaction = reactionTarget
    ? { kind: group ? 'group' : 'direct', ...reactionTarget, messageId }
    : null;
  const target = messageTarget(group ? 'group' : 'direct', {
    uid: senderId,
    account,
    groupId,
    messageId,
  });
  const conversationId = group ? `${groupId}:${senderId}` : senderId;
  return {
    messageId,
    senderId,
    ...(account && account !== senderId ? { senderAlternateId: account } : {}),
    senderIsBot: body.user_is_bot === true,
    kind: group ? 'group' : 'direct',
    conversationId,
    contextSource: () => ({
      senderName: cleanString(body.user_name) ?? undefined,
      conversationTitle: cleanString(body.group_name) ?? undefined,
      chatId: group ? groupId : senderId,
    }),
    content,
    plainText: images.length === 0 && files.length === 0,
    images,
    files,
    ...(replyTo ? { replyTo } : {}),
    addressed: group ? data.at_me === true : true,
    ...(reaction ? { reactionTarget: reaction } : {}),
    replyTarget: target,
    connectionTestTarget: target,
  };
}

/**
 * Map an `interactive_action` event onto the bridge's callback shape.
 *
 * The SDK does not type the embedded card payload, so every field is read
 * defensively: a press that cannot be attributed (no sender, no message, no
 * conversation) is dropped rather than guessed.
 */
export function normalizeTuituiAction(body) {
  if (body?.event !== 'interactive_action') return null;
  const data = body.data && typeof body.data === 'object' ? body.data : null;
  if (!data) return null;
  const user = data.user ?? data.sender ?? {};
  const senderId = cleanString(user.uid) ?? cleanString(body.uid);
  const messageId = cleanString(data.msgid) ?? cleanString(body.event_id);
  if (!senderId || !messageId) return null;
  const account = cleanString(user.account) ?? cleanString(body.user_account);
  const targeted = cleanString(data.conversation?.targeted);
  const groupId = cleanString(body.group_id) ?? cleanString(data.group_id)
    ?? (data.conversation?.type === 'group' ? targeted : null);
  const group = Boolean(groupId);
  const target = messageTarget(group ? 'group' : 'direct', {
    uid: senderId,
    account,
    groupId,
    messageId,
  });
  const action = Array.isArray(data.action) ? data.action[0] : null;
  return {
    conversationId: group ? `${groupId}:${senderId}` : senderId,
    kind: group ? 'group' : 'direct',
    senderId,
    ...(account && account !== senderId ? { senderAlternateId: account } : {}),
    senderIsBot: body.user_is_bot === true,
    messageId,
    providerMessageId: messageId,
    // Tuitui has no client-side spinner to dismiss, so the id is informational.
    callbackQueryId: messageId,
    data: action?.value ?? data.value,
    replyTarget: target,
    contextSource: () => ({
      senderName: cleanString(user.name) ?? cleanString(body.user_name) ?? undefined,
      chatTitle: cleanString(body.group_name) ?? undefined,
    }),
  };
}

/**
 * Outbound adapter over the SDK client.
 *
 * No streaming methods: Tuitui cannot edit a message fast enough to be a trace
 * surface, and the coordinator asked for one final message per turn. The
 * bridge detects their absence and sends `sendDelivery` instead.
 */
export class TuituiBotClient {
  #client;
  #signal;
  #cards = new Map();

  constructor({ client, signal }) {
    this.#client = client;
    this.#signal = signal;
  }

  #to(target) {
    if (target?.kind === 'group') return this.#client.to.group(target.groupId);
    if (target?.account) return this.#client.to.account(target.account);
    return this.#client.to.uid(target?.uid);
  }

  #editable(target, messageId) {
    const value = editableTarget(target?.kind === 'group' ? 'group' : 'direct', target ?? {});
    if (!value || !messageId) {
      const error = new Error('Tuitui cannot edit or react to this message');
      error.code = 'editable-target-unavailable';
      throw error;
    }
    return { to: this.#editableTo(value), messageId };
  }

  #editableTo(value) {
    return value.groupId
      ? this.#client.to.group(value.groupId)
      : this.#client.to.account(value.account);
  }

  #rememberCard(messageId, card) {
    if (!messageId) return;
    this.#cards.set(messageId, card);
    if (this.#cards.size > CARD_CACHE_LIMIT) {
      this.#cards.delete(this.#cards.keys().next().value);
    }
  }

  async sendText(target, text) {
    const chunks = splitMessageText(text, TUITUI_MESSAGE_LIMIT);
    const providerMessageIds = [];
    for (const [index, chunk] of chunks.entries()) {
      const result = await this.#client.im.sendText({
        to: this.#to(target),
        text: chunk,
        ...(index === 0 && target?.messageId
          ? { referenceMessageId: target.messageId } : {}),
      });
      providerMessageIds.push(...(providerIds(result).providerMessageIds ?? []));
    }
    return { providerMessageIds };
  }

  async sendDelivery(target, value) {
    const block = createTextDeliveryBlock(value);
    if (block.format !== 'markdown') return this.sendText(target, block.text);
    const providerMessageIds = [];
    for (const chunk of chunkMarkdownText(block.text, TUITUI_MESSAGE_LIMIT)) {
      const result = await this.#client.im.sendText({ to: this.#to(target), text: chunk });
      providerMessageIds.push(...(providerIds(result).providerMessageIds ?? []));
    }
    return { providerMessageIds };
  }

  async sendFile(target, file) {
    const filename = cleanString(file?.fileName) ?? 'tuitui-file';
    const contentType = cleanString(file?.mediaType) ?? 'application/octet-stream';
    const result = await this.#client.im.sendFile({
      to: this.#to(target),
      source: { data: file.bytes, filename, contentType },
    });
    return providerIds(result);
  }

  /** The SDK decides image vs attachment from the upload's MIME type. */
  sendImage(target, file) {
    return this.sendFile(target, file);
  }

  async sendInteractionCard(target, { text, markup } = {}) {
    const interactive = this.#interactiveMessage(text, markup);
    if (!interactive) {
      const error = new Error('Tuitui card has no interactive content');
      error.code = 'card-unsupported';
      throw error;
    }
    const result = await this.#client.im.sendInteractive({
      to: this.#to(target),
      interactive,
    });
    const sent = providerIds(result);
    this.#rememberCard(sent.providerMessageIds?.[0], interactive);
    return sent;
  }

  async updateInteractionCard(target, messageId, { text, markup } = {}) {
    const cached = this.#cards.get(messageId) ?? null;
    const interactive = this.#interactiveMessage(text ?? cached?.body?.content, markup, cached);
    if (!interactive) return undefined;
    await this.#client.im.modifyInteractive({
      ...this.#editable(target, messageId),
      interactive,
    });
    this.#rememberCard(messageId, interactive);
    return undefined;
  }

  editInteractionCard(target, messageId, { text, markup } = {}) {
    return this.updateInteractionCard(target, messageId, { text, markup });
  }

  async deleteMessage(target, messageId) {
    await this.#client.im.recall(this.#editable(target, messageId));
  }

  async addReaction(target, emoji, { signal } = {}) {
    signal?.throwIfAborted();
    const reactionKey = String(emoji ?? '').trim();
    const { to, messageId } = this.#editable(target, target?.messageId);
    await this.#client.im.emojiReaction({ to, messageId, emoji: reactionKey });
    return reactionKey;
  }

  async removeReaction(target, reactionKey, { signal } = {}) {
    signal?.throwIfAborted();
    const { to, messageId } = this.#editable(target, target?.messageId);
    await this.#client.im.emojiReaction({
      to,
      messageId,
      emoji: String(reactionKey ?? '').trim(),
      cancel: true,
    });
  }

  /**
   * No acknowledgement API exists, and a card press is already visible to the
   * presser, so an explicit no-op keeps the shared flow unchanged.
   */
  async answerInteractionCallback() {}

  /**
   * Build a native card from the shared `{text, markup}` render contract.
   *
   * `head.text` is required by the platform, so the first line of the question
   * becomes the heading and the rest stays in the body. An unknown markup
   * (a foreign keyboard) yields no actions rather than an unclickable card.
   */
  #interactiveMessage(text, markup, previous = null) {
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) return null;
    const [firstLine] = content.split('\n');
    const heading = (firstLine || 'DeepSeek Harness').slice(0, 64);
    const rows = Array.isArray(markup?.inline_keyboard) ? markup.inline_keyboard : [];
    const action = [];
    for (const row of rows) {
      for (const button of Array.isArray(row) ? row : []) {
        if (typeof button?.text !== 'string' || !button.text.trim()) continue;
        action.push({
          text: button.text.slice(0, 64),
          name: `dsh-${action.length}`,
          ...(button.callback_data !== undefined ? { value: button.callback_data } : {}),
        });
      }
    }
    return {
      ...(previous?.head ? { head: previous.head } : { head: { text: heading } }),
      body: { content: content.slice(0, 8_000) },
      action,
    };
  }
}

export function createTuituiRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    connectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    error: null,
    ...createTuituiBridgeStatus(),
  };
}

export class TuituiRuntime {
  #config;
  #token;
  #harness;
  #state;
  #contextEnhancement;
  #accessPolicy;
  #logger;
  #diagnostics;
  #replyTimeoutMs;
  #connectTimeoutMs;
  #createClient;
  #createSubscription;
  #fetchImpl;
  #status = createTuituiRuntimeStatus();
  #client = null;
  #bridge = null;
  #subscription = null;
  #abortController = null;
  #stopped = true;
  #starting = null;

  constructor({
    config,
    token,
    harness,
    state,
    contextEnhancement,
    accessPolicy,
    logger = console,
    replyTimeoutMs = 600_000,
    connectTimeoutMs = 20_000,
    createClient = createTuituiClient,
    createSubscription = (client, options) => client.event.subscribe(options),
    fetchImpl = fetch,
  }) {
    if (!config || !token || !harness || !state) {
      throw new TypeError('TuituiRuntime requires config, credential, Harness, and state');
    }
    if (typeof createClient !== 'function' || typeof createSubscription !== 'function') {
      throw new TypeError('TuituiRuntime requires client and subscription factories');
    }
    this.#config = config;
    this.#token = token;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#accessPolicy = accessPolicy;
    this.#logger = logger;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'tuitui', logger });
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#createClient = createClient;
    this.#createSubscription = createSubscription;
    this.#fetchImpl = fetchImpl;
  }

  get status() {
    return structuredClone(this.#status);
  }

  async sendConnectionTest(text) {
    if (!this.#status.ready || !this.#bridge) {
      const error = new Error('Tuitui bot is not connected');
      error.code = 'test-target-unavailable';
      throw error;
    }
    return this.#bridge.sendConnectionTest(text);
  }

  /**
   * Only a direct route can carry a synced question: a group has many readers,
   * and the approval queue must know exactly one actor to check.
   */
  async presentSessionSyncApproval(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge) return false;
    const route = this.#proactiveRoute(target);
    if (route.targetType !== 'user') return false;
    return this.#bridge.presentSessionSyncApproval(interaction, {
      key: options.key,
      actor: route.target,
      validate: options.validate,
      send: (text) => this.sendProactiveText(target, text, options),
    }, options);
  }

  async sendProactiveText(target, text, options = {}) {
    if (!this.#status.ready || !this.#bridge) {
      const error = new Error('Tuitui bot is not connected');
      error.code = 'bot-not-connected';
      throw error;
    }
    const route = this.#proactiveRoute(target);
    return this.#bridge.sendProactiveText(
      route.targetType === 'group'
        ? { kind: 'group', groupId: route.target }
        : { kind: 'direct', uid: route.target },
      text,
      options,
    );
  }

  /** Accept only the fixed `{kind, route:{targetType, target}}` delivery route. */
  #proactiveRoute(target) {
    const kind = target?.kind;
    const route = target?.route;
    const targetType = route?.targetType;
    const value = cleanString(route?.target);
    const valid = (kind === 'user' || kind === 'group')
      && targetType === kind
      && value
      && Object.keys(route).every((key) => key === 'targetType' || key === 'target')
      && targetType === (kind === 'group' ? 'group' : 'user');
    if (!valid) {
      const error = new TypeError('Invalid Tuitui proactive delivery target');
      error.code = 'invalid-target';
      throw error;
    }
    return { targetType, target: value };
  }

  async start() {
    if (this.#status.ready && this.#subscription) return this.status;
    if (this.#starting) return this.#starting;
    this.#starting = this.#start().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #start() {
    await this.stop();
    this.#stopped = false;
    this.#status.startedAt = new Date().toISOString();
    this.#status.connectionState = 'connecting';
    this.#status.lastError = null;
    this.#status.error = null;
    this.#diagnostics.clear();
    await atConnectionStage('harness.check', () => this.#harness.ensureRunning());
    this.#status.harnessReachable = true;
    const credential = parseTuituiCredential(this.#token);
    if (!credential) {
      const error = new TypeError('推推 App ID 与 App Secret 无效。');
      error.code = 'invalid-credential';
      throw this.#fail(error);
    }
    const controller = new AbortController();
    this.#abortController = controller;
    const client = this.#createClient(credential, { logger: this.#logger });
    this.#client = client;
    try {
      if (this.#config.platformId && this.#config.platformId !== credential.appId) {
        throw new Error('Tuitui credential does not match the saved bot');
      }
      // `thinkingTraces` stays at its false default: this channel has no stream
      // to carry them, and openThinkingStream is deliberately absent.
      this.#bridge = new TuituiHarnessBridge({
        bot: new TuituiBotClient({ client, signal: controller.signal }),
        harness: this.#harness,
        state: this.#state,
        contextEnhancement: this.#contextEnhancement,
        accessPolicy: this.#accessPolicy,
        thinkingTraces: false,
        status: this.#status,
        logger: this.#logger,
        replyTimeoutMs: this.#replyTimeoutMs,
        signal: controller.signal,
      });
      await this.#connect(client, controller.signal);
      return this.status;
    } catch (error) {
      throw this.#fail(error);
    }
  }

  #fail(error) {
    this.#status.ready = false;
    this.#status.connectionState = 'failed';
    this.#status.error = this.#diagnostics.report(error, {
      operation: 'connection.restore',
      reuse: true,
      botId: this.#config?.botId,
      automatic: true,
    }).publicError;
    this.#status.lastError = this.#status.error.message;
    void this.stop();
    return error;
  }

  #connect(client, signal) {
    if (this.#stopped) return Promise.reject(new Error('Tuitui runtime is stopped'));
    let timer;
    const ready = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(
          new Error('Tuitui WebSocket did not become ready in time'),
          { code: 'ETIMEDOUT', timeoutMs: this.#connectTimeoutMs },
        ));
      }, this.#connectTimeoutMs);
      timer?.unref?.();
      const subscription = this.#createSubscription(client, {
        onConnected: () => {
          if (this.#stopped) return;
          const now = Date.now();
          this.#status.ready = true;
          this.#status.connectionState = 'connected';
          this.#status.lastCheckedAt = now;
          this.#status.lastConnectedAt = now;
          this.#status.lastError = null;
          this.#status.error = null;
          this.#diagnostics.clear();
          resolve();
        },
        // The SDK owns reconnection; these callbacks only describe the state.
        onDisconnected: (reason) => {
          if (this.#stopped) return;
          this.#status.ready = false;
          this.#status.connectionState = 'connecting';
          this.#status.error = this.#diagnostics.report(reason, {
            operation: 'connection.monitor', botId: this.#config?.botId, automatic: true,
          }).publicError;
          this.#status.lastError = this.#status.error.message;
        },
        onError: (error) => {
          if (this.#stopped) return;
          this.#status.error = this.#diagnostics.report(error, {
            operation: 'connection.monitor', botId: this.#config?.botId, automatic: true,
          }).publicError;
          this.#status.lastError = this.#status.error.message;
        },
        onEvent: (body) => {
          this.#dispatch(client, body).catch((error) => {
            this.#logger.error?.(
              `[dsh-im:tuitui] bot ${this.#config?.botId} event handling failed:`,
              extractConnectionEvidence(error).details,
            );
          });
        },
      });
      this.#subscription = subscription;
      signal?.addEventListener('abort', () => subscription?.unsubscribe?.(), { once: true });
    });
    return ready.finally(() => clearTimeout(timer));
  }

  async #dispatch(client, body) {
    if (this.#stopped) return;
    const bridge = this.#bridge;
    if (!bridge) return;
    if (body?.event === 'single_chat' || body?.event === 'group_chat') {
      // Un-addressed group messages still reach the bridge so it counts the
      // rejection; it never replies to them.
      const message = normalizeTuituiEvent(body, {
        media: client.event.getDetailedMessageMedia(body.data),
        renderText: (data) => client.event.renderMessageBody(data),
        fetchImpl: this.#fetchImpl,
      });
      if (message) {
        if (message.addressed === true) this.#reportReceived(client, body);
        await bridge.accept(message);
      }
      return;
    }
    if (body?.event === 'interactive_action') {
      const callback = normalizeTuituiAction(body);
      if (callback) await bridge.acceptCallback(callback);
    }
  }

  /**
   * Agent step reporting is off by default and opt-in per bot. Only the events
   * the SDK documents are sent, and a failure here must never affect the reply.
   *
   * ponytail: the shared bridge exposes no tool/LLM hook, so only
   * `message_received` is reported today. `llm_output`/`after_tool_call`/
   * `agent_end` need a bridge step callback; add one when step visibility is
   * actually requested.
   */
  #reportReceived(client, body) {
    if (this.#config?.agentReport !== true) return;
    try {
      client.agent.report.message_received(client.agent.contextFromMessage(body));
    } catch (error) {
      this.#logger.debug?.('[dsh-im:tuitui] agent report failed:', error?.message ?? error);
    }
  }

  async stop() {
    this.#stopped = true;
    this.#abortController?.abort();
    this.#abortController = null;
    const subscription = this.#subscription;
    const bridge = this.#bridge;
    this.#subscription = null;
    this.#bridge = null;
    this.#client = null;
    try {
      subscription?.unsubscribe?.();
    } catch (error) {
      this.#logger.warn?.(
        `[dsh-im:tuitui] bot ${this.#config?.botId} failed to close the event stream:`,
        extractConnectionEvidence(error).details,
      );
    }
    await Promise.race([
      bridge?.waitForIdle() ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    this.#status.ready = false;
    this.#status.connectionState = 'idle';
    return this.status;
  }
}
