import { extractConnectionEvidence, createConnectionDiagnostics, atConnectionStage } from '../shared/connection-error.mjs';
import { QQBot, contentSanitizer, typingIndicator } from '@tencent-connect/qqbot-nodejs';

import {
  connectionTestTarget,
  connectionTestTargetUnavailable,
} from '../shared/connection-test.mjs';
import { t } from '../shared/i18n.mjs';
import { evaluateInboundAccess } from '../shared/inbound-access.mjs';
import { createQqBridgeStatus, QqHarnessBridge } from './qq-bridge.mjs';
import { isQqMessageAddressed, normalizeQqMentions } from './qq-mention.mjs';
import { sendMarkdownReply } from './markdown-reply.mjs';

// The fifth refused IDENTIFY requires an explicit reconnect. A socket opening
// is not a success. Only READY / RESUMED restores this bot's retry budget.
const SESSION_RETRY_MS = [60_000, 120_000, 300_000, 300_000];

function timeoutError() {
  const error = new Error('QQ WebSocket did not become ready in time');
  error.code = 'connect-timeout';
  return error;
}

export function createQqRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    qqConnectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    ...createQqBridgeStatus(),
  };
}

export class QqRuntime {
  #config;
  #appSecret;
  #harness;
  #state;
  #contextEnhancement;
  #groupHistory;
  #accessPolicy;
  #voice;
  #logger;
  #diagnostics;
  #replyTimeoutMs;
  #connectTimeoutMs;
  #createBot;
  #typingMiddleware;
  #status = createQqRuntimeStatus();
  #bot = null;
  #bridge = null;
  #consumerMode;
  #acceptExternal;
  #abortController = null;
  #runTask = null;
  #starting = null;
  #handshake = null;
  #sessionFailures = 0;
  #sessionBlock = null;

  constructor({
    config,
    appSecret,
    harness,
    state,
    contextEnhancement,
    groupHistory,
    accessPolicy,
    consumerMode,
    acceptExternal,
    voice = config?.voice,
    logger = console,
    replyTimeoutMs = 600_000,
    connectTimeoutMs = 20_000,
    createBot = (options) => new QQBot(options),
    typingMiddleware = typingIndicator,
  }) {
    if (!config || !appSecret || !harness || !state) {
      throw new TypeError('QqRuntime requires config, app secret, Harness, and state');
    }
    this.#config = config;
    this.#consumerMode = (consumerMode ?? config.consumerMode) === 'external-consumer'
      ? 'external-consumer' : 'standalone';
    this.#acceptExternal = acceptExternal;
    this.#appSecret = appSecret;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#groupHistory = groupHistory;
    this.#accessPolicy = accessPolicy;
    this.#voice = voice;
    this.#logger = logger; this.#diagnostics = createConnectionDiagnostics({ channel: 'qq', logger });
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#createBot = createBot;
    this.#typingMiddleware = typingMiddleware;
  }

  get status() {
    return structuredClone(this.#status);
  }

  async sendConnectionTest(text) {
    if (!this.#status.ready || !this.#bot) {
      throw connectionTestTargetUnavailable(t('QQ机器人'));
    }
    const ownerUserOpenid = typeof this.#config.ownerUserOpenid === 'string'
      ? this.#config.ownerUserOpenid.trim()
      : '';
    const remembered = connectionTestTarget(this.#state);
    const rememberedUserOpenid = remembered?.scope === 'c2c'
      && typeof remembered.targetId === 'string'
      ? remembered.targetId.trim()
      : '';
    const target = rememberedUserOpenid
      ? { scope: 'c2c', targetId: rememberedUserOpenid }
      : (ownerUserOpenid && ownerUserOpenid !== '*'
        ? { scope: 'c2c', targetId: ownerUserOpenid }
        : null);
    if (!target) throw connectionTestTargetUnavailable(t('QQ机器人'));
    await this.#bot.sendText(target, text);
    return { sent: true };
  }

  async presentSessionSyncQuestion(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge || options.signal?.aborted) return false;
    const actor = target?.route?.userOpenId;
    if (target?.kind !== 'user' || typeof actor !== 'string' || !actor.trim()
      || actor !== actor.trim() || options.key !== `c2c:${actor}`) return false;
    return this.#bridge.presentSessionSyncQuestion(interaction, {
      key: options.key, actor, target: { scope: 'c2c', targetId: actor },
    }, options);
  }

  async presentSessionSyncApproval(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge) return false;
    const actor = typeof target?.route?.userOpenId === 'string' ? target.route.userOpenId.trim() : '';
    if (!actor) return false;
    return this.#bridge.presentSessionSyncApproval(interaction, {
      key: options.key, actor, validate: options.validate,
      send: (text) => this.sendProactiveText(target, text),
    }, options);
  }

  async sendProactiveText(target, text, { signal, format = 'plain' } = {}) {
    const nativeId = target?.kind === 'user'
      ? (typeof target?.route?.userOpenId === 'string' ? target.route.userOpenId.trim() : '')
      : target?.kind === 'group'
        ? (typeof target?.route?.groupOpenId === 'string' ? target.route.groupOpenId.trim() : '')
        : '';
    if (!nativeId) {
      const error = new TypeError('Invalid QQ proactive delivery target');
      error.code = 'invalid-target';
      throw error;
    }
    if (!this.#status.ready || !this.#bot) {
      const error = new Error('QQ bot is not connected');
      error.code = 'bot-not-connected';
      throw error;
    }
    signal?.throwIfAborted();
    const replyTarget = {
      scope: target.kind === 'user' ? 'c2c' : 'group',
      targetId: nativeId,
    };
    if (format === 'markdown') {
      await sendMarkdownReply(this.#bot, replyTarget, text, {
        logger: this.#logger, signal, requireComplete: true,
      });
      return { sent: true };
    }
    return this.#bot.sendText(replyTarget, text);
  }

  async replyChecked(route, text, { signal } = {}) {
    if (!route || typeof route !== 'object'
      || typeof route.messageId !== 'string' || !route.messageId || route.messageId.length > 512
      || typeof route.conversationId !== 'string' || !route.conversationId || route.conversationId.length > 512
      || typeof route.actorId !== 'string' || !route.actorId || route.actorId.length > 512
      || (route.scope !== 'group' && route.scope !== 'c2c')
      || (route.scope === 'c2c' && route.actorId !== route.conversationId)
      || typeof text !== 'string' || !text.trim() || text.length > 4000) {
      throw Object.assign(new Error('bad-request'), { code: 'bad-request' });
    }
    const bot = this.#bot;
    if (!bot || !this.#status.ready || this.#status.qqConnectionState !== 'connected'
      || this.#consumerMode !== 'external-consumer') {
      throw Object.assign(new Error('bot-not-connected'), { code: 'bot-not-connected' });
    }
    signal?.throwIfAborted();
    const replyTarget = { scope: route.scope, targetId: route.conversationId, msgId: route.messageId };
    let response;
    try {
      response = await bot.sendText(replyTarget, text);
    } catch (cause) {
      throw Object.assign(new Error('reply-result-unknown', { cause }), { code: 'reply-result-unknown' });
    }
    const messageId = response?.id;
    if (typeof messageId !== 'string' || !messageId || messageId.length > 512) {
      throw Object.assign(new Error('reply-result-unknown'), { code: 'reply-result-unknown' });
    }
    return { sent: true, messageId };
  }

  get sessionRetryAt() {
    return this.#sessionBlock?.until ?? null;
  }

  async start({ manual = false } = {}) {
    if (this.#status.ready && this.#bot) return this.status;
    if (this.#starting) return this.#starting;
    if (this.#sessionBlock && Date.now() < this.sessionRetryAt && !(manual && this.sessionRetryAt === Infinity)) {
      throw this.#sessionBlock.error;
    }
    this.#starting = (this.#sessionBlock ? this.#connect() : this.#start()).finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  #blockSession(providerCode) {
    const delay = SESSION_RETRY_MS[this.#sessionFailures++];
    const message = delay === undefined
      ? t('QQ 连续拒绝创建会话（{code}），已暂停自动重连。', { code: providerCode })
      : t('QQ 拒绝创建会话（{code}），将在 {minutes} 分钟后重试。', { code: providerCode, minutes: delay / 60_000 });
    const error = this.#diagnostics.report(new Error('QQ session rejected'), {
      operation: 'connection.monitor', botId: this.#config.botId, providerCode,
      publicError: {
        code: 'qq-session-rejected', message,
        hint: t('请检查是否有其他实例在使用该机器人。若已暂停自动重连，请等待约 10 分钟后手动重连。'),
      },
    });
    this.#sessionBlock = { until: delay === undefined ? Infinity : Date.now() + delay, error };
    this.#status.ready = false;
    this.#status.qqConnectionState = 'failed';
    this.#status.lastCheckedAt = Date.now();
    this.#status.error = error.publicError;
    this.#status.lastError = message;
    // The SDK already scheduled a retry that would evict the token. Cancel it
    // synchronously, retaining the client and its normal token expiry checks.
    this.#bot.stop();
    this.#handshake?.reject(error);
  }

  async #start() {
    await this.stop();
    this.#status.startedAt = new Date().toISOString();
    this.#status.qqConnectionState = 'connecting';
    this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
    await atConnectionStage('harness.check', () => this.#harness.ensureRunning());
    this.#status.harnessReachable = true;

    const sdkLogger = {
      error: (...args) => this.#logger.error?.(...args),
      warn: (...args) => this.#logger.warn?.(...args),
      info: (...args) => this.#logger.info?.(...args),
      debug: () => {},
    };
    const bot = this.#createBot({
      appId: this.#config.appId,
      appSecret: this.#appSecret,
      accountId: this.#config.botId,
      logger: sdkLogger,
      transport: 'websocket',
      tokenPrefetch: 'sync',
      // sendText is reserved for literal notices/connection tests. Markdown
      // replies use the explicit msg_type=2 path in sendMarkdownReply().
      markdownSupport: false,
    });
    if (!bot || typeof bot.start !== 'function' || typeof bot.stop !== 'function') {
      throw new TypeError('QQ bot factory returned an invalid client');
    }
    const controller = new AbortController();
    this.#abortController = controller;
    this.#bot = bot;
    this.#bridge = this.#consumerMode === 'external-consumer' ? null : new QqHarnessBridge({
      bot,
      ownerUserOpenid: this.#config.ownerUserOpenid,
      harness: this.#harness,
      state: this.#state,
      contextEnhancement: this.#contextEnhancement,
      groupHistory: this.#groupHistory,
      accessPolicy: this.#accessPolicy,
      voice: this.#voice,
      status: this.#status,
      logger: this.#logger,
      replyTimeoutMs: this.#replyTimeoutMs,
      signal: controller.signal,
    });
    const botMentionIds = new Set([this.#config.appId]);
    bot.use(async (ctx, next) => {
      ctx.message = normalizeQqMentions(ctx.message, botMentionIds);
      await next();
    });
    // QQ delivers emoji/face messages as opaque `<faceType=..,faceId="..",ext="..">`
    // tags. Parse them into readable text so the Harness sees what the sender
    // actually meant instead of an unusable markup fragment.
    bot.use(contentSanitizer({ parseFaceTags: true }));
    if (this.#consumerMode !== 'external-consumer') {
      bot.use?.(this.#typingMiddleware({
        keepAlive: true,
        predicate: (ctx) => {
          const message = ctx?.message;
          if (!isQqMessageAddressed(message)) return false;
          if (!this.#accessPolicy) {
            return message.kind === 'group'
              || this.#config.ownerUserOpenid === '*'
              || message.senderId === this.#config.ownerUserOpenid;
          }
          return evaluateInboundAccess(this.#accessPolicy, {
            conversationType: message.kind === 'c2c' ? 'direct' : 'group',
            senderIds: message.senderId,
            text: typeof message.content === 'string' ? message.content.trim() : '',
          }).allowed;
        },
      }));
    }

    let resuming = false;
    const onReady = (data) => {
      if (controller.signal.aborted || this.#sessionBlock) return;
      resuming = false;
      this.#sessionFailures = 0;
      if (typeof data?.user?.id === 'string' && data.user.id.trim()) {
        botMentionIds.add(data.user.id.trim());
      }
      const now = Date.now();
      this.#status.ready = true;
      this.#status.qqConnectionState = 'connected';
      this.#status.lastCheckedAt = now;
      this.#status.lastConnectedAt = now;
      this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
      this.#handshake?.resolve();
    };
    const onError = (error) => {
      if (controller.signal.aborted || this.#sessionBlock) return;
      if (this.#handshake && !this.#status.ready) this.#handshake.reject(error);
      else {
        this.#status.error = this.#diagnostics.report(error, { operation: 'connection.monitor', botId: this.#config?.botId, automatic: true }).publicError;
        this.#status.lastError = this.#status.error.message;
        this.#logger.warn?.(`[dsh-im:qq] bot ${this.#config.botId} connection error:`, extractConnectionEvidence(error).details);
      }
    };
    const onMessage = (_ctx, message) => {
      if (this.#consumerMode === 'external-consumer') {
        if (controller.signal.aborted) return;
        if (typeof this.#acceptExternal !== 'function') {
          throw Object.assign(new Error('consumer-unavailable'), { code: 'consumer-unavailable' });
        }
        const task = Promise.resolve().then(() => this.#acceptExternal(message, { signal: controller.signal }));
        return task.catch((error) => {
          if (controller.signal.aborted) return;
          this.#logger.error?.(
            `[dsh-im:qq] bot ${this.#config.botId} external consumer failed:`,
            extractConnectionEvidence(error).details,
          );
        });
      }
      const task = this.#bridge?.accept(message);
      if (!task) return;
      void task.catch((error) => {
        if (controller.signal.aborted) return;
        this.#logger.error?.(
          `[dsh-im:qq] bot ${this.#config.botId} message handling failed:`,
          extractConnectionEvidence(error).details,
        );
      });
    };
    bot.on('connection', (state) => {
      if (state === 'resuming') resuming = true;
    });
    bot.on('disconnected', ({ code, reason, willReconnect }) => {
      if (controller.signal.aborted || this.#sessionBlock) return;
      // SDK 1.1.0 retires the socket on opcode 9, hiding any trailing
      // close code. Do not mislabel it 4903 or block a normal RESUME fallback.
      const refusedIdentify = code === 1000 && reason === 'Invalid gateway session'
        && !resuming && !this.#status.ready;
      resuming = false;
      if (code === 4903 || refusedIdentify) {
        this.#blockSession(code === 4903 ? 4903 : 'OP_9');
      } else if (willReconnect) {
        this.#status.ready = false;
        this.#status.qqConnectionState = 'connecting';
      }
    });
    bot.on('ready', onReady);
    bot.on('resumed', onReady);
    bot.on('error', onError);
    bot.on('message', onMessage);

    return this.#connect();
  }

  async #connect() {
    const bot = this.#bot;
    const controller = this.#abortController;
    this.#sessionBlock = null;
    this.#status.qqConnectionState = 'connecting';
    const handshake = Promise.withResolvers();
    this.#handshake = handshake;
    const runTask = Promise.resolve().then(() => bot.start(controller.signal));
    this.#runTask = runTask;
    runTask.catch((error) => {
      if (controller.signal.aborted || this.#sessionBlock || this.#runTask !== runTask) return;
      handshake.reject(error);
      this.#status.ready = false;
      this.#status.qqConnectionState = 'failed';
      this.#status.error = this.#diagnostics.report(error, { operation: 'connection.monitor', botId: this.#config?.botId, automatic: true }).publicError;
      this.#status.lastError = this.#status.error.message;
      this.#logger.error?.(`[dsh-im:qq] bot ${this.#config.botId} connection stopped:`, extractConnectionEvidence(error).details);
    });

    let timer;
    try {
      await Promise.race([
        handshake.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), this.#connectTimeoutMs);
        }),
      ]);
      return this.status;
    } catch (error) {
      if (this.#sessionBlock) throw this.#sessionBlock.error;
      this.#status.ready = false;
      this.#status.qqConnectionState = 'failed';
      this.#status.error = this.#diagnostics.report(error, { operation: 'connection.monitor', botId: this.#config?.botId, automatic: true }).publicError;
      this.#status.lastError = this.#status.error.message;
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      this.#handshake = null;
    }
  }

  async stop() {
    const bot = this.#bot;
    const bridge = this.#bridge;
    const runTask = this.#runTask;
    this.#abortController?.abort();
    this.#sessionBlock = null;
    this.#sessionFailures = 0;
    this.#abortController = null;
    this.#bot = null;
    this.#bridge = null;
    this.#runTask = null;
    try {
      bot?.stop();
    } catch (error) {
      this.#logger.warn?.(`[dsh-im:qq] bot ${this.#config.botId} failed to stop cleanly:`, extractConnectionEvidence(error).details);
    }
    await Promise.race([
      runTask?.catch(() => undefined) ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    await bridge?.waitForIdle();
    this.#status.ready = false;
    this.#status.qqConnectionState = 'idle';
    return this.status;
  }
}
