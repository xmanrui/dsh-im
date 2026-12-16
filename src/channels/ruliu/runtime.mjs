import { randomUUID } from 'node:crypto';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import { createConnectionDiagnostics, atConnectionStage } from '../shared/connection-error.mjs';
import { sendRememberedConnectionTest } from '../shared/connection-test.mjs';
import { fetchImageBuffer } from '../shared/image-prompt.mjs';
import { fetchFileStream } from '../shared/file-download.mjs';
import { RuliuApi, extractFilesFromContent } from './ruliu-api.mjs';
import { parseRuliuCredential } from './credentials.mjs';
import { prepareRuliuImageBase64 } from './media.mjs';
import { replaceFacePlaceholders } from './emoji.mjs';
import {
  RULIU_DEFAULT_CALLBACK_PORT,
  resolveRuliuCallbackUrl,
  ruliuCallbackPath,
} from './callback-url.mjs';
import { createRuliuBridgeStatus, RuliuHarnessBridge } from './ruliu-bridge.mjs';

const RULIU_IMAGE_AUTH_HOSTS = ['api.im.baidu.com', 'apiin.im.baidu.com'];

/**
 * A compact fingerprint of the machine's real network addresses.
 *
 * Loopback, link-local and internal interfaces are ignored: they carry no
 * routable connection, and macOS `awdl`/`llw` link-local addresses come and go
 * without meaning the network changed. Everything else (Wi-Fi, wired, VPN
 * utun) participates, so a switch or VPN change yields a different value.
 */
export function networkFingerprint(interfaces = osNetworkInterfaces()) {
  if (!interfaces || typeof interfaces !== 'object') return '';
  const entries = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!Array.isArray(addresses)) continue;
    for (const item of addresses) {
      if (!item || item.internal === true) continue;
      const address = typeof item.address === 'string' ? item.address : '';
      if (address === '' || address.startsWith('fe80:') || address.startsWith('169.254.')) continue;
      entries.push(`${name}:${String(item.family ?? '')}:${address}`);
    }
  }
  entries.sort();
  return entries.join('|');
}

/**
 * True when the watchdog timer fired far later than scheduled, which is what
 * a machine suspend/resume (or a frozen process) looks like to a Node timer.
 */
export function watchdogGapDetected({
  now,
  lastTickAt,
  intervalMs,
  factor = 2,
} = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(lastTickAt) || lastTickAt <= 0) return false;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return false;
  return now - lastTickAt > intervalMs * factor;
}

/**
 * Decide whether the long connection needs to be rebuilt.
 *
 * The Ruliu SDK reconnects on the socket's close event, but a half-open socket
 * (typical after a laptop sleep or a network change) never fires close: the
 * SDK still reports `connected` while the server answers no more pings. The
 * runtime therefore treats a `connected` socket that produced no pong or
 * inbound event for a while as stale, and rebuilds it. A `disconnected`
 * socket means the SDK's own retry loop has already given up.
 */
export function websocketNeedsRecovery({
  state,
  lastActivityAt,
  now,
  staleAfterMs,
} = {}) {
  if (state === 'disconnected') return true;
  if (state !== 'connected') return false;
  if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0) return true;
  return Number.isFinite(now) && Number.isFinite(staleAfterMs)
    && now - lastActivityAt > staleAfterMs;
}

function chatIdFromTarget(target) {
  if (typeof target?.chatId === 'string' && target.chatId !== '') return target.chatId;
  const route = target?.route ?? target;
  if (route?.userId !== undefined && route?.userId !== null && String(route.userId) !== '') {
    return `private:${String(route.userId)}`;
  }
  if (route?.groupId !== undefined && route?.groupId !== null && String(route.groupId) !== '') {
    return `group:${String(route.groupId)}`;
  }
  const error = new Error('如流投递目标无效。');
  error.code = 'invalid-target';
  throw error;
}

function platformMediaUrl(value) {
  try {
    const target = new URL(value);
    if (target.protocol === 'http:'
      && (target.hostname === 'im.baidu.com' || target.hostname.endsWith('.im.baidu.com'))) {
      target.protocol = 'https:';
      return target.href;
    }
  } catch {
    // Let the shared downloader report the malformed URL.
  }
  return value;
}

export function createRuliuRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    connectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    error: null,
    callbackUrl: null,
    callbackError: null,
    ...createRuliuBridgeStatus(),
  };
}

export class RuliuRuntime {
  #config;
  #token;
  #harness;
  #state;
  #contextEnhancement;
  #accessPolicy;
  #logger;
  #diagnostics;
  #replyTimeoutMs;
  #callbackServer;
  #callbackListenPort;
  #callbackBaseUrl;
  #autoRegisterCallback;
  #messageFormat;
  #transport;
  #wsGateway;
  #createWebSocketClient;
  #credential;
  #createApi;
  #status = createRuliuRuntimeStatus();
  #api;
  #bridge;
  #ws;
  #wsWatchdog;
  #wsWatchdogBusy = false;
  #wsWatchdogIntervalMs;
  #wsStaleAfterMs;
  #wsReconnectTimeoutMs;
  #wsLastActivityAt = 0;
  #wsDisconnectedObservedAt = 0;
  #wsLastTickAt = 0;
  #wsNetworkFingerprint = null;
  #readNetworkInterfaces;
  #abortController;
  #stopped = true;
  #routeRegistered = false;

  constructor({
    config,
    token,
    harness,
    state,
    contextEnhancement,
    accessPolicy,
    logger = console,
    replyTimeoutMs = 600_000,
    callbackServer,
    callbackListenPort = RULIU_DEFAULT_CALLBACK_PORT,
    callbackBaseUrl = '',
    autoRegisterCallback = true,
    messageFormat = 'text',
    transport = 'webhook',
    wsGateway = 'infoflow-open-gateway.baidu.com',
    wsWatchdogIntervalMs = 60_000,
    wsStaleAfterMs = 360_000,
    wsReconnectTimeoutMs = 60_000,
    readNetworkInterfaces = osNetworkInterfaces,
    createWebSocketClient = null,
    createApi = (options) => new RuliuApi(options),
  }) {
    if (!config || !token || !harness || !state || !callbackServer) {
      throw new TypeError('RuliuRuntime requires config, credential, Harness, state, and callbackServer');
    }
    this.#config = config;
    this.#token = token;
    this.#harness = harness;
    this.#state = state;
    this.#contextEnhancement = contextEnhancement;
    this.#accessPolicy = accessPolicy;
    this.#logger = logger;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'ruliu', logger });
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#callbackServer = callbackServer;
    this.#callbackListenPort = callbackListenPort;
    this.#callbackBaseUrl = callbackBaseUrl;
    this.#autoRegisterCallback = autoRegisterCallback !== false;
    this.#messageFormat = messageFormat;
    this.#transport = transport === 'websocket' ? 'websocket' : 'webhook';
    this.#wsGateway = String(wsGateway || 'infoflow-open-gateway.baidu.com');
    this.#wsWatchdogIntervalMs = Number.isFinite(Number(wsWatchdogIntervalMs))
      && Number(wsWatchdogIntervalMs) > 0 ? Number(wsWatchdogIntervalMs) : 60_000;
    this.#wsStaleAfterMs = Number.isFinite(Number(wsStaleAfterMs))
      && Number(wsStaleAfterMs) > 0 ? Number(wsStaleAfterMs) : 360_000;
    this.#wsReconnectTimeoutMs = Number.isFinite(Number(wsReconnectTimeoutMs))
      && Number(wsReconnectTimeoutMs) > 0 ? Number(wsReconnectTimeoutMs) : 60_000;
    this.#readNetworkInterfaces = typeof readNetworkInterfaces === 'function'
      ? readNetworkInterfaces : osNetworkInterfaces;
    this.#createWebSocketClient = createWebSocketClient;
    this.#createApi = createApi;
  }

  get status() {
    return structuredClone(this.#status);
  }

  async sendConnectionTest(text) {
    if (!this.#status.ready || !this.#api) {
      const error = new Error('如流机器人尚未连接');
      error.code = 'test-target-unavailable';
      throw error;
    }
    await sendRememberedConnectionTest({
      state: this.#state,
      text,
      channelLabel: '如流',
      send: (target, value) => this.#api.sendText(chatIdFromTarget(target), value),
    });
  }

  async sendProactiveText(target, text, options = {}) {
    if (!this.#status.ready || !this.#api) {
      const error = new Error('如流机器人尚未连接');
      error.code = 'bot-not-connected';
      throw error;
    }
    await this.#api.sendText(chatIdFromTarget(target), text);
    return { sent: true };
  }

  async start() {
    if (this.#status.ready) return this.status;
    await this.stop();
    this.#stopped = false;
    this.#status.startedAt = new Date().toISOString();
    this.#status.connectionState = 'connecting';
    this.#status.error = null;
    this.#status.lastError = null;
    this.#status.callbackError = null;
    this.#abortController = new AbortController();
    try {
      const credential = parseRuliuCredential(this.#token);
      this.#credential = credential;
      await atConnectionStage('harness.check', () => this.#harness.ensureRunning());
      this.#status.harnessReachable = true;
      this.#api = this.#createApi({
        ...credential,
        messageFormat: this.#messageFormat,
        logger: this.#logger,
        signal: this.#abortController.signal,
      });
      await this.#api.getAccessToken();
      const api = this.#api;
      const bot = {
        sendText: (target, text) => api.sendText(chatIdFromTarget(target), text),
        sendImage: (target, file) => this.#sendImage(target, file),
        sendFile: (target, file) => this.#sendFile(target, file),
        sendTyping: () => Promise.resolve(),
      };
      this.#bridge = new RuliuHarnessBridge({
        bot,
        harness: this.#harness,
        state: this.#state,
        contextEnhancement: this.#contextEnhancement,
        accessPolicy: this.#accessPolicy,
        status: this.#status,
        logger: this.#logger,
        replyTimeoutMs: this.#replyTimeoutMs,
        signal: this.#abortController.signal,
      });
      this.#status.callbackUrl = null;
      let callbackUrl = null;
      if (this.#transport === 'websocket') {
        await this.#connectWebSocket(credential);
        if (this.#autoRegisterCallback) {
          // The official SDK waits briefly after the WebSocket opens before
          // switching the bot's callback mode, giving the gateway time to
          // register the connection.
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          const result = await api.enableWebSocket({ token: credential.checkToken });
          if (!result.ok) {
            const error = new Error(`切换如流长连接失败：${result.message}`);
            error.code = 'ruliu-ws-mode-failed';
            throw error;
          }
        }
      } else {
        callbackUrl = resolveRuliuCallbackUrl({
          callbackBaseUrl: this.#callbackBaseUrl,
          callbackListenPort: this.#callbackListenPort,
          botId: this.#config.botId,
        });
        this.#status.callbackUrl = callbackUrl;
        this.#callbackServer.registerRoute({
          botId: this.#config.botId,
          path: ruliuCallbackPath(this.#config.botId),
          onRequest: (request, raw) => this.#handleWebhook(request, raw),
        });
        this.#routeRegistered = true;
        if (this.#callbackServer.listening !== true) await this.#callbackServer.start();
      }
      this.#status.ready = true;
      this.#status.connectionState = 'connected';
      this.#status.lastConnectedAt = Date.now();
      this.#diagnostics.clear?.();
      if (this.#transport === 'webhook' && this.#autoRegisterCallback && callbackUrl) {
        try {
          const result = await api.registerCallback({
            callbackUrl,
            checkToken: credential.checkToken,
            encodingAESKey: credential.encodingAESKey,
          });
          if (!result.ok) {
            this.#status.callbackError = result.message;
            this.#logger.warn?.('[dsh-im:ruliu] automatic callback registration failed:', result.message);
          }
        } catch (error) {
          this.#status.callbackError = String(error?.message ?? error);
          this.#logger.warn?.('[dsh-im:ruliu] automatic callback registration failed:', error);
        }
      }
      return this.status;
    } catch (error) {
      this.#status.ready = false;
      this.#status.connectionState = 'failed';
      const publicError = this.#diagnostics.report(error, {
        operation: 'connection.restore',
        reuse: true,
        botId: this.#config?.botId,
        automatic: true,
      }).publicError;
      this.#status.error = publicError;
      this.#status.lastError = publicError.message;
      await this.stop();
      throw error;
    }
  }

  async stop() {
    this.#stopped = true;
    this.#stopWebSocketWatchdog();
    this.#abortController?.abort();
    this.#abortController = null;
    try {
      this.#ws?.disconnect?.();
    } catch (error) {
      this.#logger.warn?.('[dsh-im:ruliu] WebSocket disconnect failed:', error);
    }
    this.#ws = null;
    this.#wsWatchdogBusy = false;
    this.#wsLastActivityAt = 0;
    this.#wsDisconnectedObservedAt = 0;
    this.#wsLastTickAt = 0;
    this.#wsNetworkFingerprint = null;
    this.#credential = null;
    if (this.#routeRegistered && this.#callbackServer) {
      this.#callbackServer.unregisterRoute(this.#config.botId);
      this.#routeRegistered = false;
    }
    if (this.#callbackServer?.listening === true && this.#callbackServer.routeCount() === 0) {
      await this.#callbackServer.stop().catch(() => undefined);
    }
    this.#bridge = null;
    this.#api = null;
    this.#status.ready = false;
    if (this.#status.connectionState !== 'failed') this.#status.connectionState = 'idle';
  }

  async #connectWebSocket(credential) {
    let WSClient;
    if (typeof this.#createWebSocketClient === 'function') {
      WSClient = null;
    } else {
      const sdk = await import('@core-workspace/infoflow-sdk-nodejs');
      WSClient = sdk.WSClient ?? sdk.default?.WSClient;
      if (typeof WSClient !== 'function') {
        throw new Error('如流长连接需要 @core-workspace/infoflow-sdk-nodejs 的 WSClient。');
      }
    }
    const sdkLogger = {
      error: (...args) => this.#logger.error?.('[dsh-im:ruliu-ws]', ...args),
      warn: (...args) => this.#logger.warn?.('[dsh-im:ruliu-ws]', ...args),
      info: () => {},
      debug: () => {},
      trace: () => {},
    };
    const options = {
      appId: credential.appKey,
      appKey: credential.appKey,
      appSecret: credential.appSecret,
      baseUrl: credential.apiHost,
      wsGateway: this.#wsGateway,
      logger: sdkLogger,
    };
    const ws = typeof this.#createWebSocketClient === 'function'
      ? this.#createWebSocketClient(options)
      : new WSClient(options);
    if (!ws || typeof ws.connect !== 'function') {
      throw new Error('如流 WebSocket 客户端创建失败。');
    }
    this.#ws = ws;
    this.#wsLastActivityAt = 0;
    this.#wsDisconnectedObservedAt = 0;
    ws.on('private.*', (event) => this.#handleWebSocketEvent(event));
    ws.on('group.*', (event) => this.#handleWebSocketEvent(event));
    ws.on('heartbeat', (event) => {
      // The SDK dispatches both its own outgoing pings and the server's pongs
      // as `heartbeat`; only a pong proves the far end is still answering.
      if (event?.data?.type === 'pong') this.#noteWebSocketActivity();
    });
    ws.on('connected', () => {
      this.#noteWebSocketActivity();
      this.#wsDisconnectedObservedAt = 0;
      if (!this.#stopped) {
        this.#status.connectionState = 'connected';
        this.#status.lastConnectedAt = Date.now();
      }
    });
    ws.on('disconnected', () => {
      if (this.#stopped) return;
      if (this.#wsDisconnectedObservedAt === 0) this.#wsDisconnectedObservedAt = Date.now();
      this.#status.connectionState = 'reconnecting';
      this.#logger.warn?.('[dsh-im:ruliu] WebSocket disconnected; waiting for recovery');
    });
    ws.on('error', (error) => {
      this.#logger.warn?.('[dsh-im:ruliu] WebSocket error:', error?.message ?? error);
    });
    await ws.connect();
    this.#noteWebSocketActivity();
    this.#startWebSocketWatchdog();
  }

  #noteWebSocketActivity() {
    this.#wsLastActivityAt = Date.now();
  }

  #startWebSocketWatchdog() {
    this.#stopWebSocketWatchdog();
    if (this.#stopped || !this.#ws) return;
    this.#wsLastTickAt = Date.now();
    this.#wsNetworkFingerprint = this.#currentNetworkFingerprint();
    const timer = setInterval(() => {
      void this.#checkWebSocket();
    }, this.#wsWatchdogIntervalMs);
    timer.unref?.();
    this.#wsWatchdog = timer;
  }

  #stopWebSocketWatchdog() {
    if (this.#wsWatchdog) clearInterval(this.#wsWatchdog);
    this.#wsWatchdog = null;
  }

  #currentNetworkFingerprint() {
    try {
      return networkFingerprint(this.#readNetworkInterfaces?.());
    } catch {
      return '';
    }
  }

  async #checkWebSocket() {
    if (this.#stopped || this.#transport !== 'websocket') return;
    const ws = this.#ws;
    const now = Date.now();
    const lastTickAt = this.#wsLastTickAt;
    this.#wsLastTickAt = now;
    const fingerprint = this.#currentNetworkFingerprint();
    const networkChanged = this.#wsNetworkFingerprint !== null
      && fingerprint !== this.#wsNetworkFingerprint;
    this.#wsNetworkFingerprint = fingerprint;
    if (!ws || this.#wsWatchdogBusy) return;
    const state = typeof ws.getState === 'function' ? ws.getState() : 'connected';
    if (state === 'connected' && networkChanged) {
      await this.#recoverWebSocket('local network changed');
      return;
    }
    if (state === 'connected' && watchdogGapDetected({
      now,
      lastTickAt,
      intervalMs: this.#wsWatchdogIntervalMs,
    })) {
      // The timer skipped: the machine was suspended. A socket that survived
      // sleep may or may not still be routed, so rebuild instead of trusting it.
      await this.#recoverWebSocket('machine resumed from suspend');
      return;
    }
    if (state === 'disconnected') {
      // The SDK's own retry loop never leaves the state this way while it is
      // retrying, so only rebuild once the disconnect has been observed for a
      // full watchdog interval (guards against racing its reconnect).
      if (this.#wsDisconnectedObservedAt === 0) {
        this.#wsDisconnectedObservedAt = now;
        return;
      }
      if (now - this.#wsDisconnectedObservedAt < this.#wsWatchdogIntervalMs) return;
    }
    if (!websocketNeedsRecovery({
      state,
      lastActivityAt: this.#wsLastActivityAt,
      now,
      staleAfterMs: this.#wsStaleAfterMs,
    })) return;
    await this.#recoverWebSocket(state === 'connected'
      ? 'no pong or inbound event within the stale window'
      : `state=${state}`);
  }

  async #recoverWebSocket(reason) {
    if (this.#stopped || this.#wsWatchdogBusy) return;
    const ws = this.#ws;
    if (!ws) return;
    this.#wsWatchdogBusy = true;
    try {
      this.#logger.warn?.(`[dsh-im:ruliu] WebSocket ${reason}; rebuilding the long connection`);
      this.#status.connectionState = 'reconnecting';
      try {
        ws.disconnect?.();
      } catch {
        // The reconnect below still replaces a stale socket.
      }
      this.#noteWebSocketActivity();
      const reconnect = Promise.resolve().then(() => ws.connect());
      reconnect.catch(() => undefined);
      let timer;
      try {
        await Promise.race([
          reconnect,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error('WebSocket reconnect timed out');
              error.code = 'ruliu-ws-reconnect-timeout';
              reject(error);
            }, this.#wsReconnectTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      this.#noteWebSocketActivity();
      this.#wsDisconnectedObservedAt = 0;
      this.#status.connectionState = 'connected';
      this.#status.lastConnectedAt = Date.now();
      this.#status.lastError = null;
      this.#status.error = null;
      this.#logger.info?.('[dsh-im:ruliu] WebSocket long connection restored');
    } catch (error) {
      this.#logger.warn?.('[dsh-im:ruliu] WebSocket reconnect failed:', String(error?.message ?? error));
      this.#status.connectionState = 'reconnecting';
      try {
        ws.disconnect?.();
      } catch {
        // The next watchdog tick retries the rebuild.
      }
      if (this.#wsDisconnectedObservedAt === 0) this.#wsDisconnectedObservedAt = Date.now();
    } finally {
      this.#wsWatchdogBusy = false;
    }
  }

  async #handleWebSocketEvent(event) {
    const data = event?.data;
    this.#noteWebSocketActivity();
    let parsed = this.#api?.parsePlainPayload(data?.raw, { chatType: data?.chatType });
    if (parsed?.kind === 'message') parsed = await this.#enrichParsed(parsed);
    if (parsed?.kind === 'ignore') {
      this.#logger.info?.('[dsh-im:ruliu] ignored inbound:', parsed.reason);
      return;
    }
    this.#acceptParsed(parsed);
  }

  async #enrichParsed(parsed) {
    if (!parsed || parsed.kind !== 'message') return parsed;
    const wantsFace = typeof parsed.text === 'string' && parsed.text.includes('[表情]');
    const wantsFile = parsed.needsFileDetail === true;
    if (!wantsFace && !wantsFile) return parsed;
    if (!this.#api || !this.#credential) {
      return wantsFile ? { kind: 'ignore', reason: '文件消息缺少如流连接信息' } : parsed;
    }
    const group = parsed.chatType === 'group';
    const receiverType = group ? 2 : 7;
    const receiverId = group ? parsed.targetId : this.#credential.agentId;
    if (!parsed.senderId || receiverId === null || receiverId === undefined
      || String(receiverId) === '' || !parsed.messageId) {
      return wantsFile ? { kind: 'ignore', reason: '文件消息缺少会话或消息标识' } : parsed;
    }
    try {
      const item = await this.#api.getMessageDetail({
        fromId: parsed.senderId,
        receiverId,
        receiverType,
        msgId: parsed.messageId,
      });
      const next = { ...parsed };
      delete next.needsFileDetail;
      if (wantsFile) {
        const files = extractFilesFromContent(item?.content ?? item);
        if (files.length > 0) {
          next.files = files;
        } else {
          this.#logger.warn?.('[dsh-im:ruliu] file detail did not contain a file descriptor');
          if ((next.text ?? '') === '' && (next.images?.length ?? 0) === 0) {
            return { kind: 'ignore', reason: '无法解析如流文件消息' };
          }
        }
      }
      if (wantsFace) {
        const blocks = item?.content?.blocks;
        if (Array.isArray(blocks)) {
          next.text = replaceFacePlaceholders(parsed.text, blocks);
        }
      }
      return next;
    } catch (error) {
      this.#logger.warn?.('[dsh-im:ruliu] message detail lookup failed:', error);
      return wantsFile ? { kind: 'ignore', reason: '获取如流文件详情失败' } : parsed;
    }
  }

  #acceptParsed(parsed) {
    if (!parsed || parsed.kind !== 'message') return;
    const kind = parsed.chatType === 'group' ? 'group' : 'direct';
    const target = { chatId: parsed.chatId };
    const images = (parsed.images ?? []).map((image) => ({
      ...(image.name ? { name: image.name } : {}),
      ...(image.mediaType ? { mediaType: image.mediaType } : {}),
      ...(Number.isFinite(image.size) ? { size: image.size } : {}),
      load: async (options = {}) => {
        if (!image.requiresAuth) return fetchImageBuffer(platformMediaUrl(image.url), { ...options });
        if (!this.#api) {
          const error = new Error('如流机器人尚未连接');
          error.code = 'bot-not-connected';
          throw error;
        }
        const accessToken = await this.#api.getAccessToken();
        return fetchImageBuffer(platformMediaUrl(image.url), {
          ...options,
          headers: { ...(options.headers ?? {}), authorization: `Bearer-${accessToken}` },
          allowedHosts: RULIU_IMAGE_AUTH_HOSTS,
        });
      },
    }));
    const files = (parsed.files ?? []).map((file) => ({
      name: file.name ?? 'ruliu-file',
      ...(file.mediaType ? { mediaType: file.mediaType } : {}),
      ...(Number.isFinite(file.size) ? { size: file.size } : {}),
      load: async ({ signal } = {}) => {
        try {
          if (typeof file.url === 'string' && file.url !== '') {
            return await fetchFileStream(platformMediaUrl(file.url), { signal });
          }
          if (typeof file.fid === 'string' && file.fid !== '') {
            if (!this.#api) {
              const error = new Error('如流机器人尚未连接');
              error.code = 'bot-not-connected';
              throw error;
            }
            const accessToken = await this.#api.getAccessToken();
            const resolved = await this.#api.getFileDownloadUrl({
              fid: file.fid,
              chatType: parsed.chatType,
              chatId: parsed.chatType === 'group' ? parsed.targetId : undefined,
              fileMsgId: parsed.messageId,
            });
            const stream = await fetchFileStream(platformMediaUrl(resolved.url), {
              signal,
              headers: { 'x-openapi-gateway-identity': `Bearer-${accessToken}` },
            });
            return {
              ...stream,
              ...(resolved.fileName ? { name: resolved.fileName } : {}),
              ...(file.mediaType ? { mediaType: file.mediaType } : {}),
            };
          }
          throw new Error('如流文件消息缺少下载地址和 fid。');
        } catch (error) {
          this.#logger.warn?.('[dsh-im:ruliu] file download failed:', String(error?.message ?? error));
          throw error;
        }
      },
    }));
    const message = {
      messageId: parsed.messageId ?? `ruliu-${randomUUID()}`,
      providerMessageId: parsed.messageId,
      conversationId: parsed.targetId,
      kind,
      senderId: parsed.senderId,
      senderName: parsed.senderId,
      content: parsed.text,
      controlText: parsed.text,
      addressed: true,
      plainText: parsed.text !== '' && images.length === 0 && files.length === 0,
      images,
      files,
      replyTarget: target,
      connectionTestTarget: target,
    };
    setImmediate(() => {
      void this.#bridge?.accept(message).catch((error) => {
        this.#logger.warn?.('[dsh-im:ruliu] inbound message handling failed:', error);
      });
    });
  }

  async #sendImage(target, file) {
    if (!this.#status.ready || !this.#api) {
      const error = new Error('如流机器人尚未连接');
      error.code = 'bot-not-connected';
      throw error;
    }
    const base64 = await prepareRuliuImageBase64(file);
    await this.#api.sendImage(chatIdFromTarget(target), base64);
    return { sent: true };
  }

  async #sendFile(target, file) {
    if (!this.#status.ready || !this.#api) {
      const error = new Error('如流机器人尚未连接');
      error.code = 'bot-not-connected';
      throw error;
    }
    const bytes = file?.bytes;
    if (!bytes || bytes.length === 0) {
      const error = new Error('如流文件内容为空。');
      error.code = 'artifact-empty';
      throw error;
    }
    const fileName = String(file?.fileName ?? 'ruliu-file')
      .replace(/[\r\n]+/gu, ' ')
      .trim() || 'ruliu-file';
    const uploaded = await this.#api.uploadFile({ bytes, fileName });
    const message = `文件：${fileName}\n`
      + `临时下载链接（24 小时内有效）：\n${uploaded.url}`;
    await this.#api.sendText(chatIdFromTarget(target), message, { format: 'md' });
    return { sent: true };
  }

  async #handleWebhook(request, raw) {
    if (!this.#api || this.#stopped) {
      return { kind: 'reply', status: 503, body: 'route not ready' };
    }
    let parsed;
    try {
      parsed = this.#api.parseInbound(request, raw);
    } catch (error) {
      this.#logger.warn?.('[dsh-im:ruliu] inbound parse failed:', error);
      return { kind: 'reply', status: 500, body: 'failed to parse message' };
    }
    if (parsed?.kind === 'reply') return parsed;
    if (parsed?.kind === 'ignore') {
      this.#logger.info?.('[dsh-im:ruliu] ignored inbound:', parsed.reason);
      return null;
    }
    if (parsed?.kind !== 'message') return null;
    void this.#enrichParsed(parsed).then((enriched) => this.#acceptParsed(enriched)).catch((error) => {
      this.#logger.warn?.('[dsh-im:ruliu] inbound enrichment failed:', error);
    });
    return null;
  }
}
