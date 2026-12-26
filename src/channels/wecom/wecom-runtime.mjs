import https from 'node:https';
import { createConnectionDiagnostics, atConnectionStage } from '../shared/connection-error.mjs';
import { WSAuthFailureError, WSClient, WSReconnectExhaustedError } from '@wecom/aibot-node-sdk';

import { createWecomBridgeStatus, WecomHarnessBridge } from './wecom-bridge.mjs';
import { sendRememberedConnectionTest } from '../shared/connection-test.mjs';
import { t } from '../shared/i18n.mjs';
import { chunkMarkdownText } from '../shared/markdown-chunks.mjs';

function timeoutError() {
  const error = new Error('Enterprise WeChat WebSocket connection or authentication timed out');
  error.code = 'connect-timeout';
  return error;
}

// The SDK wraps the subscription response in a plain Error. Extract only the
// numeric code, never the provider's free-form message or proxy URL.
function connectionFailure(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const auth = /^Authentication failed: .* \(code: (-?\d{1,12})\)$/su.exec(message);
  if (auth || error instanceof WSAuthFailureError) {
    return Object.assign(new Error('WeCom subscription rejected'), {
      code: 'EAUTH', providerCode: auth?.[1],
    });
  }
  if (error?.code === 'ERR_PROXY_TUNNEL') {
    const status = /HTTP\/\d(?:\.\d)? (\d{3})\b/u.exec(message);
    return Object.assign(new Error('WeCom WebSocket proxy tunnel failed'), {
      code: 'ERR_PROXY_CONNECTION_FAILED', status: status ? Number(status[1]) : undefined,
    });
  }
  const upgrade = /^Unexpected server response: (\d{3})$/u.exec(message);
  if (upgrade) return Object.assign(new Error('WeCom WebSocket upgrade failed'), {
    code: 'http-error', status: Number(upgrade[1]),
  });
  if (message === 'Opening handshake has timed out') {
    return Object.assign(timeoutError(), { attemptTimedOut: true });
  }
  return error;
}

export function createWecomRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    wecomConnectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    ...createWecomBridgeStatus(),
  };
}

export class WecomRuntime {
  #config;
  #secret;
  #harness;
  #state;
  #contextEnhancement;
  #accessPolicy;
  #logger;
  #diagnostics;
  #replyTimeoutMs;
  #streamRotateAfterMs;
  #streamSilentProbeMs;
  #connectTimeoutMs;
  #maxReconnectAttempts;
  #createClient;
  #createBridge;
  #status = createWecomRuntimeStatus();
  #client = null;
  #subscriptionTimer;
  #bridge = null;
  #starting = null;
  #startController = null;
  #runtimeController = null;

  constructor({
    config,
    secret,
    harness,
    state,
    contextEnhancement,
    accessPolicy,
    logger = console,
    replyTimeoutMs = 600_000,
    streamRotateAfterMs = 510_000,
    streamSilentProbeMs = 120_000,
    connectTimeoutMs = 20_000,
    maxReconnectAttempts = 10,
    createClient = (options) => new WSClient(options),
    createBridge = (options) => new WecomHarnessBridge(options),
  }) {
    if (!config || !secret || !harness || !state) {
      throw new TypeError('WecomRuntime requires config, secret, Harness, and state');
    }
    this.#config = config;
    this.#secret = secret;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#accessPolicy = accessPolicy;
    this.#logger = logger; this.#diagnostics = createConnectionDiagnostics({ channel: 'wecom', logger });
    this.#createBridge = createBridge;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#streamRotateAfterMs = streamRotateAfterMs;
    this.#streamSilentProbeMs = streamSilentProbeMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#maxReconnectAttempts = maxReconnectAttempts;
    this.#createClient = createClient;
  }

  get status() {
    return structuredClone(this.#status);
  }

  async start() {
    if (this.#status.ready && this.#client) return this.status;
    if (this.#starting) return this.#starting;
    this.#runtimeController?.abort(new DOMException('Enterprise WeChat runtime replaced', 'AbortError'));
    const controller = new AbortController();
    this.#startController = controller;
    this.#runtimeController = controller;
    this.#starting = this.#start(controller.signal).finally(() => {
      if (this.#startController === controller) this.#startController = null;
      this.#starting = null;
    });
    return this.#starting;
  }

  async #start(signal) {
    await this.#stopActive();
    signal.throwIfAborted();
    this.#status.startedAt = new Date().toISOString();
    this.#status.wecomConnectionState = 'connecting';
    this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
    await atConnectionStage('harness.check', () => this.#harness.ensureRunning());
    this.#status.harnessReachable = true;

    signal.throwIfAborted();
    // ws provides createConnection, which otherwise skips Node's environment
    // proxy agent. Use the Host's own policy (including NO_PROXY) when enabled.
    const agent = https.globalAgent;
    const proxyEnv = agent.options?.proxyEnv;
    const proxyConfigured = Boolean(proxyEnv?.https_proxy || proxyEnv?.HTTPS_PROXY);
    // Leave room for the SDK's reconnect delay and a second attempt. The
    // original startup deadline still bounds all handshakes and subscriptions.
    const attemptTimeout = Math.min(8_000, Math.ceil(this.#connectTimeoutMs * 0.4));
    // Transport errors are reported through the typed events below. Raw SDK
    // messages may contain credentials, proxy addresses or incoming frames.
    const sdkLogger = {
      debug() {},
      info() {},
      warn: (message) => {
        if (typeof message !== 'string') return;
        const ack = /^(Reply|Heartbeat) ack error: .*?errcode=(-?\d{1,12}),/u.exec(message);
        if (ack) this.#logger.warn?.(`[dsh-im:wecom-sdk] ${ack[1]} ack error`, { providerCode: ack[2] });
        if (message.startsWith('Reply ack timeout')) this.#logger.warn?.('[dsh-im:wecom-sdk] reply ack timeout');
        if (message.startsWith('Received disconnected_event:')) this.#logger.warn?.('[dsh-im:wecom-sdk] connection replaced by server');
      },
      error: (message) => {
        // These SDK failures have no corresponding error event.
        if (typeof message === 'string' && message.startsWith('Failed to send reply for reqId ')) {
          this.#logger.error?.('[dsh-im:wecom-sdk] failed to send reply');
        }
        if (['Failed to send auth frame:', 'Failed to parse WebSocket message:',
          'Failed to send heartbeat:', 'Failed to handle message:', 'File download failed:'].includes(message)) {
          this.#logger.error?.('[dsh-im:wecom-sdk]', message);
        }
      },
    };
    let socket;
    const client = this.#createClient({
      botId: this.#config.remoteBotId,
      secret: this.#secret,
      logger: sdkLogger,
      maxReconnectAttempts: this.#maxReconnectAttempts,
      wsOptions: {
        handshakeTimeout: attemptTimeout,
        ...(proxyEnv ? { agent } : {}),
        // ws exposes the individual connection here. Terminating just this
        // socket lets the SDK apply its normal retry limits and backoff.
        finishRequest(request, webSocket) {
          socket = webSocket;
          request.end();
        },
      },
    });
    if (!client || typeof client.connect !== 'function' || typeof client.disconnect !== 'function') {
      throw new TypeError('Enterprise WeChat client factory returned an invalid client');
    }
    this.#client = client;
    this.#bridge = this.#createBridge({
      client,
      harness: this.#harness,
      state: this.#state,
      contextEnhancement: this.#contextEnhancement,
      accessPolicy: this.#accessPolicy,
      status: this.#status,
      logger: this.#logger,
      replyTimeoutMs: this.#replyTimeoutMs,
      streamRotateAfterMs: this.#streamRotateAfterMs,
      streamSilentProbeMs: this.#streamSilentProbeMs,
      signal,
    });

    let readyResolve;
    let readyReject;
    let authenticated = false;
    let stage = 'connection.start';
    let attempts = 1;
    let lastFailure;
    let startedAt = Date.now();
    const ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const trace = (event) => {
      try {
        this.#logger.info?.('[dsh-im:wecom] connection', {
          event, stage, attempts, proxyConfigured, durationMs: Date.now() - startedAt,
        });
      } catch { /* A logger cannot interrupt connection setup. */ }
    };
    const recordFailure = (error) => {
      let hint;
      if (error.code === 'connect-timeout') {
        hint = stage === 'credential.verify'
          ? t('企业微信 WebSocket 已连接，但未收到订阅认证结果。请检查机器人凭据和网络连接。')
          : t('企业微信 WebSocket 握手超时，请检查 DSH 进程的代理和网络设置。');
      } else if (error.code === 'ERR_STREAM_PREMATURE_CLOSE' && stage === 'credential.verify') {
        hint = t('企业微信 WebSocket 在订阅认证完成前断开。请检查网络和代理是否支持长连接。');
      }
      this.#status.error = this.#diagnostics.report(error, {
        operation: 'connection.monitor', botId: this.#config.botId, reuse: true,
        // Deduplicate background failures only. A repeated startup failure
        // needs the last attempt's count and elapsed time in the RPC response.
        automatic: authenticated,
        stage, transport: 'websocket', host: 'openws.work.weixin.qq.com',
        attempts, proxyConfigured, durationMs: Date.now() - startedAt,
        timeoutMs: error.attemptTimedOut ? attemptTimeout : this.#connectTimeoutMs,
        publicError: { hint },
      }).publicError;
      this.#status.lastError = this.#status.error.message;
    };
    const onConnected = () => {
      if (this.#client !== client || signal.aborted) return;
      stage = 'credential.verify';
      lastFailure = undefined;
      trace('connected');
      this.#status.lastCheckedAt = Date.now();
      // The SDK sends aibot_subscribe on open, but only starts heartbeats
      // after authentication. A lost response otherwise leaves an idle socket.
      if (socket && this.#maxReconnectAttempts !== 0) {
        const pending = socket;
        this.#subscriptionTimer = setTimeout(() => {
          if (this.#client !== client || signal.aborted || pending !== socket || stage !== 'credential.verify') return;
          onError(Object.assign(timeoutError(), { attemptTimedOut: true }));
          pending.terminate();
        }, attemptTimeout);
      }
    };
    const onAuthenticated = () => {
      if (this.#client !== client || signal.aborted) return;
      clearTimeout(this.#subscriptionTimer);
      authenticated = true;
      trace('authenticated');
      stage = 'connection.poll';
      attempts = 1;
      lastFailure = undefined;
      const now = Date.now();
      this.#status.ready = true;
      this.#status.wecomConnectionState = 'connected';
      this.#status.lastCheckedAt = now;
      this.#status.lastConnectedAt = now;
      this.#status.lastError = null; this.#status.error = null; this.#diagnostics.clear();
      readyResolve();
    };
    const onDisconnected = () => {
      if (this.#client !== client) return;
      clearTimeout(this.#subscriptionTimer);
      if (stage === 'credential.verify' && !lastFailure) {
        onError(Object.assign(new Error('WeCom closed before subscription completed'), {
          code: 'ERR_STREAM_PREMATURE_CLOSE',
        }));
      }
      trace('disconnected');
      this.#status.ready = false;
      this.#status.wecomConnectionState = 'connecting';
      this.#status.lastCheckedAt = Date.now();
    };
    const onReconnecting = () => {
      if (this.#client !== client) return;
      if (authenticated && stage === 'connection.poll') {
        startedAt = Date.now();
        attempts = 0;
      }
      stage = 'connection.start';
      attempts++;
      trace('reconnecting');
      this.#status.ready = false;
      this.#status.wecomConnectionState = 'connecting';
      this.#status.lastCheckedAt = Date.now();
    };
    const onError = (error) => {
      if (this.#client !== client || signal.aborted) return;
      const exhausted = error instanceof WSAuthFailureError || error instanceof WSReconnectExhaustedError;
      const failure = exhausted && lastFailure ? lastFailure : connectionFailure(error);
      const terminal = exhausted || (!authenticated && failure.code === 'EAUTH');
      if (failure.code === 'EAUTH') stage = 'credential.verify';
      if (!authenticated && terminal) readyReject(failure);
      if (terminal) {
        this.#status.ready = false;
        this.#status.wecomConnectionState = 'failed';
      }
      lastFailure = failure;
      recordFailure(failure);
    };
    const onMessage = (frame) => this.#bridge?.accept(frame);
    client.on('connected', onConnected);
    client.on('authenticated', onAuthenticated);
    client.on('disconnected', onDisconnected);
    client.on('reconnecting', onReconnecting);
    client.on('error', onError);
    client.on('message', onMessage);
    // Menus are opened explicitly with /m or /menu; chat entry stays silent.
    client.on('event.template_card_event', (frame) => this.#bridge?.acceptEvent(frame));

    let timer;
    try {
      trace('connecting');
      client.connect();
      await Promise.race([
        ready,
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
        new Promise((_, reject) => {
          // A concrete SDK failure is more useful than a timeout during backoff.
          timer = setTimeout(() => reject(lastFailure ?? timeoutError()), this.#connectTimeoutMs);
        }),
      ]);
      return this.status;
    } catch (error) {
      if (signal.aborted) {
        await this.#stopActive();
        throw error;
      }
      this.#status.ready = false;
      this.#status.wecomConnectionState = 'failed';
      recordFailure(error);
      await this.#stopActive();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop() {
    const starting = this.#starting;
    this.#startController?.abort(new DOMException('Enterprise WeChat runtime stopped', 'AbortError'));
    this.#runtimeController?.abort(new DOMException('Enterprise WeChat runtime stopped', 'AbortError'));
    this.#runtimeController = null;
    await this.#stopActive();
    await starting?.catch(() => undefined);
    return this.status;
  }

  async sendConnectionTest(text) {
    return sendRememberedConnectionTest({
      state: this.#state,
      text,
      channelLabel: t('企业微信机器人'),
      send: async ({ chatId }, content) => {
        if (!this.#status.ready || !this.#client) {
          throw new Error('Enterprise WeChat runtime is not connected');
        }
        await this.#client.sendMessage(chatId, {
          msgtype: 'markdown',
          markdown: { content },
        });
      },
    });
  }

  async presentSessionSyncApproval(target, interaction, options = {}) {
    if (!this.#status.ready || !this.#bridge) return false;
    const actor = typeof target?.route?.chatId === 'string' ? target.route.chatId.trim() : '';
    if (!actor) return false;
    return this.#bridge.presentSessionSyncApproval(interaction, {
      key: options.key, actor, validate: options.validate,
      send: (text) => this.sendProactiveText(target, text),
    }, options);
  }

  async sendProactiveText(target, text, { signal, format = 'plain' } = {}) {
    const chatId = typeof target?.route?.chatId === 'string'
      ? target.route.chatId.trim() : '';
    if ((target?.kind !== 'user' && target?.kind !== 'group') || !chatId) {
      const error = new TypeError('Invalid Enterprise WeChat proactive delivery target');
      error.code = 'invalid-target';
      throw error;
    }
    if (!this.#status.ready || !this.#client) {
      const error = new Error('Enterprise WeChat runtime is not connected');
      error.code = 'bot-not-connected';
      throw error;
    }
    signal?.throwIfAborted();
    // At most three UTF-8 bytes per UTF-16 unit: stay within the existing
    // bridge's 18,000-byte budget while keeping Markdown structures intact.
    const chunks = format === 'markdown' ? chunkMarkdownText(text, 6_000) : [text];
    for (const content of chunks) {
      signal?.throwIfAborted();
      await this.#client.sendMessage(chatId, {
        msgtype: 'markdown', markdown: { content },
      });
    }
    return { sent: true };
  }

  async #stopActive() {
    clearTimeout(this.#subscriptionTimer);
    const client = this.#client;
    const bridge = this.#bridge;
    this.#client = null;
    this.#bridge = null;
    try {
      client?.disconnect();
      client?.removeAllListeners?.();
    } catch (error) {
      this.#logger.warn?.(`[dsh-im:wecom] bot ${this.#config.botId} failed to stop cleanly`);
    }
    await bridge?.waitForIdle();
    this.#status.ready = false;
    this.#status.wecomConnectionState = 'idle';
  }
}
