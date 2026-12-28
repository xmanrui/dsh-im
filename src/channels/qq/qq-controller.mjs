import { extractConnectionEvidence, atConnectionStage, createConnectionDiagnostics } from '../shared/connection-error.mjs';
import { createHash, randomUUID } from 'node:crypto';

import { connectionTestMessage } from '../shared/connection-test.mjs';
import { t } from '../shared/i18n.mjs';
import { publicMessageFailure } from '../shared/message-failure.mjs';
import { deriveQqBotIdentity, maskQqAppId } from './config-store.mjs';
import { ExclusiveInboundConsumers, normalizeExternalText } from './external-consumer.mjs';
import { publicQqStateError } from './state-error.mjs';
import { verifyQqApp } from './verify-app.mjs';
import { normalizeQqVoiceSettings, validQqVoiceSettings } from './voice-settings.mjs';

const ACTIVE_ATTEMPT_STATES = new Set(['starting', 'pending', 'refreshing', 'connecting']);
const TERMINAL_ATTEMPT_STATES = new Set(['connected', 'failed', 'cancelled']);
const QR_TTL_MS = 5 * 60_000;

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function safeError(code, message) {
  return Object.freeze({ code, message });
}

function connectionError(error, message) {
  return publicQqStateError(error) ?? safeError('connection-failed', message);
}

function accountFingerprint({ appId, botId }) {
  return createHash('sha256').update(JSON.stringify({ provider: 'qq', appId, botId })).digest('hex');
}

function isQqConnected(runtime) {
  const status = runtime?.status;
  return status?.ready === true
    && status.qqConnectionState === 'connected'
    && status.harnessReachable === true;
}

function publicAttempt(record) {
  if (!record) return null;
  return {
    attemptId: record.id,
    status: record.state,
    qrRevision: record.qrRevision,
    pollIntervalMs: 1_000,
    ...(record.verificationUrl ? { verificationUrl: record.verificationUrl } : {}),
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(record.botId ? { botId: record.botId } : {}),
    ...(record.error ? { error: structuredClone(record.error) } : {}),
  };
}

export class QqController {
  #qrAuth;
  #credentials;
  #configStore;
  #voiceDefaults;
  #createRuntime;
  #verifyApp;
  #deleteState;
  #logger;
  #diagnostics;
  #runtimes = new Map();
  #inboundConsumers = new ExclusiveInboundConsumers();
  #errors = new Map();
  #attempts = new Map();
  #activeAttemptId = null;
  #transitions = new Map();
  #revision = 0;
  #closed = false;

  constructor({
    qrAuth,
    credentials,
    configStore,
    voice,
    createRuntime,
    verifyApp = verifyQqApp,
    deleteState = async () => {},
    logger = console,
  }) {
    if (!qrAuth || typeof qrAuth.start !== 'function') throw new TypeError('QQ QR auth is required');
    if (!credentials || typeof credentials.resolve !== 'function'
      || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
      throw new TypeError('QqController requires the DSH credential provider');
    }
    if (!configStore || typeof configStore.list !== 'function'
      || typeof configStore.save !== 'function' || typeof configStore.remove !== 'function') {
      throw new TypeError('QqController requires a config store');
    }
    if (typeof createRuntime !== 'function') throw new TypeError('createRuntime is required');
    if (typeof verifyApp !== 'function') throw new TypeError('verifyApp must be a function');
    this.#qrAuth = qrAuth;
    this.#credentials = credentials;
    this.#configStore = configStore;
    this.#voiceDefaults = normalizeQqVoiceSettings(voice);
    this.#createRuntime = createRuntime;
    this.#verifyApp = verifyApp;
    this.#deleteState = deleteState;
    this.#logger = logger;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'qq', logger });
  }

  get diagnostics() { return this.#diagnostics; }

  #failure(error, code, message) {
    const stage = code.startsWith('qr-') ? 'qr.begin' : code === 'activation-failed' ? 'activation' : 'connection.start';
    return this.#diagnostics.report(error, { reuse: true, stage, publicError: { code, message } }).publicError;
  }

  async initialize() {
    if (this.#closed) return this.status();
    for (const { botId } of this.#configStore.list()) {
      await this.#withBotTransition(botId, async () => {
        // A queued connection can follow a change of ownership or a removal.
        const config = this.#configStore.get(botId);
        if (!config) return;
        const runtime = this.#runtimes.get(botId);
        const status = runtime?.status;
        if (this.#closed || status?.ready || status?.qqConnectionState === 'connecting'
          || runtime?.sessionRetryAt > Date.now()) return;
        try {
          if (runtime?.sessionRetryAt != null) {
            await runtime.start();
            this.#errors.delete(config.botId);
            return;
          }
          const appSecret = await this.#resolveSecret(config.secretRef);
          if (!appSecret) {
            this.#errors.set(config.botId, safeError('missing-secret', t('QQ 机器人凭据缺失，请移除后重新扫码。')));
            return;
          }
          await this.#startRuntime(config, appSecret);
          this.#errors.delete(config.botId);
        } catch (error) {
          this.#errors.set(config.botId, this.#diagnostics.report(error, { reuse: true, publicError: connectionError(error, t('QQ 连接未就绪，插件会自动重试。')) , stage: 'connection.start' }).publicError);

        } finally {
          this.#touch();
        }
      });
    }
    return this.status();
  }

  async startProvisioning() {
    if (this.#closed) throw new Error('QQ controller is closed');
    if (this.#activeAttemptId) await this.cancelProvisioning(this.#activeAttemptId);
    let firstQrResolve;
    let firstQrReject;
    const firstQr = new Promise((resolve, reject) => {
      firstQrResolve = resolve;
      firstQrReject = reject;
    });
    const record = {
      id: randomUUID(),
      state: 'starting',
      createdAt: Date.now(),
      expiresAt: null,
      qrRevision: 0,
      verificationUrl: null,
      controller: new AbortController(),
      dispose: null,
      task: null,
      error: null,
      botId: null,
    };
    this.#attempts.set(record.id, record);
    this.#activeAttemptId = record.id;
    this.#touch();

    try {
      record.dispose = this.#qrAuth.start({
        onQrDisplayed: (url) => {
          if (record.controller.signal.aborted || TERMINAL_ATTEMPT_STATES.has(record.state)) return;
          const verificationUrl = cleanString(url);
          if (!verificationUrl) return;
          record.verificationUrl = verificationUrl;
          record.qrRevision += 1;
          record.expiresAt = Date.now() + QR_TTL_MS;
          record.state = 'pending';
          this.#touch();
          firstQrResolve();
        },
        onQrExpired: () => {
          if (record.controller.signal.aborted || TERMINAL_ATTEMPT_STATES.has(record.state)) return;
          record.state = 'refreshing';
          record.verificationUrl = null;
          record.expiresAt = null;
          this.#touch();
        },
        onSuccess: (credentials) => {
          if (record.controller.signal.aborted || TERMINAL_ATTEMPT_STATES.has(record.state)) return;
          record.task = this.#completeProvisioning(record, credentials);
        },
        onFailure: (error) => {
          if (record.controller.signal.aborted || TERMINAL_ATTEMPT_STATES.has(record.state)) return;
          record.state = 'failed';
          record.error = this.#failure(error, 'qr-connect-failed', t('QQ 扫码服务暂时不可用，请重新生成二维码。'));
          if (this.#activeAttemptId === record.id) this.#activeAttemptId = null;
          this.#touch();
          firstQrReject(error);
        },
      }, { signal: record.controller.signal });
      await firstQr;
      return publicAttempt(record);
    } catch (error) {
      if (record.controller.signal.aborted) {
        record.state = 'cancelled';
        record.error = safeError('cancelled', t('扫码绑定已取消。'));
      } else if (!TERMINAL_ATTEMPT_STATES.has(record.state)) {
        record.state = 'failed';
        record.error = this.#failure(error, 'qr-start-failed', t('无法生成 QQ 二维码，请稍后重试。'));
      }
      if (this.#activeAttemptId === record.id) this.#activeAttemptId = null;
      this.#touch();
      throw error;
    }
  }

  registrationStatus(attemptId) {
    return publicAttempt(this.#attempts.get(attemptId));
  }

  async bindCredentials({ appId, appSecret } = {}) {
    if (this.#closed) throw new Error('QQ controller is closed');
    const normalizedAppId = cleanString(appId);
    const normalizedSecret = cleanString(appSecret);
    if (!normalizedAppId || !normalizedSecret) {
      throw new TypeError('QQ AppID and AppSecret are required');
    }
    if (this.#activeAttemptId) await this.cancelProvisioning(this.#activeAttemptId);
    if (this.#closed) throw new Error('QQ controller is closed');
    const identity = deriveQqBotIdentity(normalizedAppId);
    await this.#withBotTransition(identity.botId, async () => {
      if (this.#closed) throw new Error('QQ controller is closed');
      const previousConfig = this.#configStore.getByAppId(normalizedAppId);
      const previousSecret = await atConnectionStage('credential.read', () => this.#credentials.resolve(identity.secretRef), 'credential-store');
      if (this.#closed) throw new Error('QQ controller is closed');
      const config = {
        botId: identity.botId,
        consumerMode: previousConfig?.consumerMode ?? 'standalone',
        appId: normalizedAppId,
        secretRef: identity.secretRef,
        ownerUserOpenid: previousConfig?.ownerUserOpenid ?? '*',
        createdAt: previousConfig?.createdAt ?? new Date().toISOString(),
        connectedAt: new Date().toISOString(),
      };
      await atConnectionStage('credential.save', () => this.#credentials.set(identity.secretRef, normalizedSecret), 'credential-store');
      try {
        await atConnectionStage('account.save', () => this.#configStore.save(config), 'account-config');
      } catch (error) {
        await this.#restoreCredential(identity.secretRef, previousSecret);
        throw error;
      }
      try {
        await this.#startRuntime(config, normalizedSecret);
        this.#errors.delete(identity.botId);
      } catch (error) {
        this.#errors.set(identity.botId, this.#diagnostics.report(error, { reuse: true, publicError: connectionError(error, t('QQ 机器人已绑定，消息连接暂未就绪。')) , stage: 'connection.start' }).publicError);

      }
      this.#touch();
    });
    return this.status();
  }

  async cancelProvisioning(attemptId) {
    const record = this.#attempts.get(attemptId);
    if (!record) return null;
    if (!TERMINAL_ATTEMPT_STATES.has(record.state)) {
      record.controller.abort();
      record.dispose?.();
      await record.task?.catch(() => undefined);
      if (!TERMINAL_ATTEMPT_STATES.has(record.state)) record.state = 'cancelled';
      record.error ??= safeError('cancelled', t('扫码绑定已取消。'));
    }
    if (this.#activeAttemptId === record.id) this.#activeAttemptId = null;
    this.#touch();
    return publicAttempt(record);
  }

  async updateVoice(botId, voice) {
    if (!validQqVoiceSettings(voice)) throw new TypeError('Invalid QQ voice settings');
    await this.#withBotTransition(botId, async () => {
      if (this.#closed) throw new Error('QQ controller is closed');
      const config = this.#configStore.get(botId);
      if (!config) throw new Error('Unknown QQ bot');
      await this.#configStore.save({ ...config, voice });
      this.#touch();
    });
    return this.status();
  }

  async reconnectBot(botId) {
    await this.#withBotTransition(botId, async () => {
      const config = this.#requireBot(botId);
      const secret = await this.#resolveSecret(config.secretRef);
      if (!secret) throw new Error('QQ bot secret is missing');
      try {
        const runtime = this.#runtimes.get(botId);
        if (runtime?.sessionRetryAt != null) await runtime.start({ manual: true });
        else await this.#startRuntime(config, secret);
        this.#errors.delete(botId);
      } catch (error) {
        this.#errors.set(botId, this.#diagnostics.report(error, { reuse: true, publicError: connectionError(error, t('QQ 连接仍未就绪，请稍后重试。')) , stage: 'connection.start' }).publicError);
        throw error;
      } finally {
        this.#touch();
      }
    });
    return this.status();
  }

  async sendConnectionTest(botId) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown QQ bot');
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || typeof runtime.sendConnectionTest !== 'function') {
        const error = new Error(t('QQ机器人尚未连接'));
        error.code = 'test-target-unavailable';
        throw error;
      }
      await runtime.sendConnectionTest(connectionTestMessage(
        t('QQ 机器人（{appId}）', { appId: maskQqAppId(config.appId) }),
      ));
      return { sent: true };
    });
  }

  async #deliveryAccount(config, signal) {
    let verified;
    try {
      signal?.throwIfAborted();
      const resolved = await this.#credentials.resolve(config.secretRef);
      signal?.throwIfAborted();
      const appSecret = cleanString(resolved?.value);
      if (!appSecret) throw new Error('Account credentials unavailable');
      verified = await this.#verifyApp({ appId: config.appId, appSecret,
        ...(signal ? { signal } : {}) });
    } catch (cause) {
      signal?.throwIfAborted();
      const error = new Error('Account credentials could not be verified', { cause });
      error.code = 'account-unverified';
      throw error;
    }
    signal?.throwIfAborted();
    if (!verified?.appId || verified.appId !== config.appId) {
      const error = new Error('Authenticated account identity changed');
      error.code = 'account-changed';
      throw error;
    }
    const fingerprint = accountFingerprint(config);
    return { fingerprint, ...(verified.name ? { name: verified.name } : {}) };
  }

  async describeDeliveryAccount(botId, { signal } = {}) {
    this.#assertOpen('capability-unavailable');
    return this.#withBotTransition(botId, async () => {
      this.#assertOpen('capability-unavailable');
      const config = this.#requireBot(botId);
      const account = await this.#deliveryAccount(config, signal);
      this.#assertOpen('capability-unavailable');
      return { version: 1, botId, channel: 'qq', account,
        connected: isQqConnected(this.#runtimes.get(botId)),
        capabilities: ['proactive-text-checked', 'exclusive-text-consumer', 'reply-text-checked'] };
    });
  }

  async consumeInbound(botId, { expectedFingerprint, onEvent, signal } = {}) {
    this.#assertOpen();
    return this.#withBotTransition(botId, async () => {
      this.#assertOpen();
      signal?.throwIfAborted();
      const config = this.#requireBot(botId);
      const account = await this.#deliveryAccount(config, signal);
      this.#assertOpen('capability-unavailable');
      signal?.throwIfAborted();
      if (account.fingerprint !== expectedFingerprint) {
        const error = new Error('Authenticated account identity changed');
        error.code = 'account-changed';
        throw error;
      }
      const dispose = this.#inboundConsumers.register(botId, { fingerprint: expectedFingerprint, onEvent, signal });
      try {
        const saved = { ...config, consumerMode: 'external-consumer' };
        await this.#configStore.save(saved);
        // Once ownership is persisted the old standalone bridge must stop,
        // even if registration is cancelled or credential resolution fails.
        await this.#stopRuntime(botId);
        this.#assertOpen('capability-unavailable');
        signal?.throwIfAborted();
        const resolved = await this.#credentials.resolve(saved.secretRef);
        this.#assertOpen('capability-unavailable');
        signal?.throwIfAborted();
        const appSecret = cleanString(resolved?.value);
        if (!appSecret) {
          const error = new Error('account-unverified');
          error.code = 'account-unverified';
          throw error;
        }
        await this.#startRuntime(saved, appSecret);
        this.#assertOpen('capability-unavailable');
        signal?.throwIfAborted();
        this.#errors.delete(botId);
        this.#touch();
        return dispose;
      } catch (error) {
        dispose();
        throw error;
      }
    });
  }

  async replyChecked(botId, route, text, { expectedFingerprint, signal } = {}) {
    this.#assertOpen();
    return this.#withBotTransition(botId, async () => {
      this.#assertOpen();
      const config = this.#requireBot(botId);
      const account = await this.#deliveryAccount(config, signal);
      this.#assertOpen('capability-unavailable');
      signal?.throwIfAborted();
      if (account.fingerprint !== expectedFingerprint) {
        const error = new Error('Authenticated account identity changed');
        error.code = 'account-changed';
        throw error;
      }
      const runtime = this.#runtimes.get(botId);
      if (config.consumerMode !== 'external-consumer' || !isQqConnected(runtime)
        || typeof runtime.replyChecked !== 'function') {
        const error = new Error('capability-unavailable');
        error.code = 'capability-unavailable';
        throw error;
      }
      const lease = this.#inboundConsumers.signalFor(botId, expectedFingerprint);
      return runtime.replyChecked(route, text, {
        signal: signal ? AbortSignal.any([signal, lease]) : lease,
      });
    });
  }

  async sendProactiveText(botId, target, text, options = {}) {
    const checked = options.expectedFingerprint !== undefined;
    this.#assertOpen(checked ? 'capability-unavailable' : undefined);
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown QQ bot');
    return this.#withBotTransition(botId, async () => {
      this.#assertOpen(checked ? 'capability-unavailable' : undefined);
      if (checked) {
        const current = this.#requireBot(botId);
        const account = await this.#deliveryAccount(current, options.signal);
        this.#assertOpen('capability-unavailable');
        if (account.fingerprint !== options.expectedFingerprint) {
          const error = new Error('Authenticated account identity changed');
          error.code = 'account-changed';
          throw error;
        }
        options.beforeSend?.();
        this.#assertOpen('capability-unavailable');
        options.signal?.throwIfAborted();
      }
      const runtime = this.#runtimes.get(botId);
      const ready = checked ? isQqConnected(runtime) : runtime?.status?.ready;
      if (!ready || typeof runtime.sendProactiveText !== 'function') {
        const error = new Error(t('QQ机器人尚未连接'));
        error.code = 'bot-not-connected';
        throw error;
      }
      return runtime.sendProactiveText(target, text, options);
    });
  }

  async presentSessionSyncQuestion(botId, target, interaction, options = {}) {
    if (!this.#configStore.get(botId) || options.signal?.aborted) return false;
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || options.signal?.aborted) return false;
      return runtime.presentSessionSyncQuestion?.(target, interaction, options) ?? false;
    });
  }

  async presentSessionSyncApproval(botId, target, interaction, options = {}) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown QQ bot');
    return this.#withBotTransition(botId, async () => {
      const runtime = this.#runtimes.get(botId);
      if (!runtime?.status?.ready || typeof runtime.presentSessionSyncApproval !== 'function') {
        const error = new Error(t('QQ机器人尚未连接'));
        error.code = 'bot-not-connected';
        throw error;
      }
      return runtime.presentSessionSyncApproval(target, interaction, options);
    });
  }

  async deleteBot(botId) {
    const warnings = [];
    await this.#withBotTransition(botId, async () => {
      const config = this.#requireBot(botId);
      const previous = await atConnectionStage('credential.read', () => this.#credentials.resolve(config.secretRef), 'credential-store');
      await this.#stopRuntime(botId);
      try {
        await atConnectionStage('credential.remove', () => this.#credentials.unset(config.secretRef), 'credential-store');
        await atConnectionStage('account.remove', () => this.#configStore.remove(botId), 'account-config');
      } catch (error) {
        if (!this.#configStore.get(botId)) {
          warnings.push(this.#diagnostics.report(error, { operation: 'bot.delete', stage: 'workspace.cleanup', warning: true,
            publicError: { code: 'workspace-cleanup-failed', message: '账号已移除，但本地状态清理失败。' } }).publicError);
        } else {
          if (previous?.value) {
            await atConnectionStage('credential.save', () => this.#credentials.set(config.secretRef, previous.value), 'credential-store').catch(() => undefined);
            await this.#startRuntime(config, previous.value).catch(() => undefined);
          }
          throw new Error('Unable to remove the QQ bot safely.', { cause: error });
        }
      }
      this.#inboundConsumers.remove(botId);
      await this.#deleteState({ botId, config }).catch(error => { warnings.push(this.#diagnostics.report(error, { reuse: true, operation: 'bot.delete', stage: 'state.cleanup', resource: 'account-state', warning: true, publicError: { code: 'cleanup-failed', message: '账号已移除，但本地状态清理失败。' } }).publicError); });
      this.#errors.delete(botId);
      this.#touch();
    });
    return { ...this.status(), ...(warnings.length ? { warnings } : {}) };
  }

  status() {
    const bots = this.#configStore.list().map((config) => {
      const runtimeStatus = this.#runtimes.get(config.botId)?.status ?? null;
      const connected = runtimeStatus?.ready === true
        && runtimeStatus.qqConnectionState === 'connected'
        && runtimeStatus.harnessReachable === true;
      const state = connected ? 'connected'
        : runtimeStatus?.qqConnectionState === 'connecting' ? 'connecting'
          : this.#errors.has(config.botId) || runtimeStatus?.qqConnectionState === 'failed'
            ? 'error' : 'offline';
      return {
        botId: config.botId,
        state,
        connected,
        configured: true,
        voice: normalizeQqVoiceSettings(config.voice ?? this.#voiceDefaults),
        bot: { name: t('QQ机器人'), appIdMasked: maskQqAppId(config.appId) },
        health: {
          status: connected ? 'healthy' : state === 'error' ? 'error' : 'offline',
          summary: connected ? t('QQ WebSocket 长连接运行正常')
            : runtimeStatus?.error?.message ?? this.#errors.get(config.botId)?.message
              ?? (state === 'error' ? t('QQ 连接未就绪，插件会自动重试') : t('QQ 连接当前离线')),
          lastCheckedAt: runtimeStatus?.lastCheckedAt ?? null,
          lastConnectedAt: runtimeStatus?.lastConnectedAt ?? null,
        },
        stats: {
          messagesReceived: runtimeStatus?.messagesReceived ?? 0,
          messagesReplied: runtimeStatus?.messagesReplied ?? 0,
        },
        lastMessageError: publicMessageFailure(runtimeStatus?.lastMessageError),
        error: structuredClone(runtimeStatus?.error ?? this.#errors.get(config.botId) ?? null),
      };
    });
    const connectedCount = bots.filter((bot) => bot.connected).length;
    const active = this.#activeAttemptId ? this.#attempts.get(this.#activeAttemptId) : null;
    return {
      schemaVersion: 1,
      revision: this.#revision,
      state: active && ACTIVE_ATTEMPT_STATES.has(active.state) ? 'provisioning'
        : bots.length === 0 ? 'disconnected'
          : connectedCount === bots.length ? 'connected'
            : connectedCount > 0 ? 'degraded' : 'offline',
      bots,
      totals: { configured: bots.length, connected: connectedCount },
      ...(active && ACTIVE_ATTEMPT_STATES.has(active.state)
        ? { provisioning: publicAttempt(active) } : {}),
    };
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#inboundConsumers.close();
    if (this.#activeAttemptId) await this.cancelProvisioning(this.#activeAttemptId);
    await Promise.allSettled([...this.#transitions.values()]);
    await Promise.allSettled([...this.#runtimes.keys()].map((botId) => this.#stopRuntime(botId)));
  }

  async #completeProvisioning(record, credentials) {
    try {
      record.state = 'connecting';
      record.verificationUrl = null;
      record.expiresAt = null;
      this.#touch();
      const credential = Array.isArray(credentials) ? credentials[0] : null;
      const appId = cleanString(credential?.appId);
      const appSecret = cleanString(credential?.appSecret);
      const ownerUserOpenid = cleanString(credential?.userOpenid);
      if (!appId || !appSecret || !ownerUserOpenid) {
        throw new Error('QQ authorization returned incomplete credentials');
      }
      record.botId = await this.#activateBot(record, { appId, appSecret, ownerUserOpenid });
      record.state = 'connected';
      record.error = null;
    } catch (error) {
      if (record.controller.signal.aborted) {
        record.state = 'cancelled';
        record.error = safeError('cancelled', t('扫码绑定已取消。'));
      } else {
        record.state = 'failed';
        record.error = this.#failure(error, 'activation-failed', t('QQ 已授权，但无法安全保存接入配置。'));

      }
    } finally {
      record.dispose?.();
      if (this.#activeAttemptId === record.id) this.#activeAttemptId = null;
      this.#touch();
    }
  }

  async #activateBot(record, { appId, appSecret, ownerUserOpenid }) {
    const identity = deriveQqBotIdentity(appId);
    return this.#withBotTransition(identity.botId, async () => {
      record.controller.signal.throwIfAborted();
      const previousConfig = this.#configStore.getByAppId(appId);
      const previousSecret = await atConnectionStage('credential.read', () => this.#credentials.resolve(identity.secretRef), 'credential-store');
      const config = {
        botId: identity.botId,
        consumerMode: previousConfig?.consumerMode ?? 'standalone',
        appId,
        secretRef: identity.secretRef,
        ownerUserOpenid,
        createdAt: previousConfig?.createdAt ?? new Date().toISOString(),
        connectedAt: new Date().toISOString(),
      };
      await atConnectionStage('credential.save', () => this.#credentials.set(identity.secretRef, appSecret), 'credential-store');
      try {
        if (record.controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        await atConnectionStage('account.save', () => this.#configStore.save(config), 'account-config');
      } catch (error) {
        await this.#restoreCredential(identity.secretRef, previousSecret);
        throw error;
      }
      try {
        if (record.controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        await this.#startRuntime(config, appSecret);
        this.#errors.delete(identity.botId);
      } catch (error) {
        if (record.controller.signal.aborted) {
          await this.#stopRuntime(identity.botId);
          if (previousConfig) await atConnectionStage('account.save', () => this.#configStore.save(previousConfig), 'account-config').catch(() => undefined);
          else {
            const removed = await atConnectionStage('account.remove', () => this.#configStore.remove(identity.botId), 'account-config').catch(() => null);
            if (removed) {
              await this.#deleteState({ botId: identity.botId, config }).catch((cleanupError) => {
                this.#logger.warn?.('[dsh-im:qq] cancelled bot state cleanup failed:', extractConnectionEvidence(cleanupError).details);
              });
            }
          }
          await this.#restoreCredential(identity.secretRef, previousSecret);
          throw error;
        }
        this.#errors.set(identity.botId, this.#diagnostics.report(error, { reuse: true, publicError: connectionError(error, t('QQ 机器人已绑定，消息连接暂未就绪。')) , stage: 'connection.start' }).publicError);

      }
      this.#touch();
      return identity.botId;
    });
  }

  async #startRuntime(config, appSecret) {
    if (this.#closed) throw new Error('QQ controller is closed');
    await this.#stopRuntime(config.botId);
    if (this.#closed) throw new Error('QQ controller is closed');
    let runtime;
    runtime = await atConnectionStage('runtime.prepare', () => this.#createRuntime({
      botId: config.botId, config, appSecret,
      voice: () => this.#configStore.get(config.botId)?.voice ?? this.#voiceDefaults,
      acceptExternal: async (event, { signal } = {}) => {
        const assertCurrent = () => {
          this.#assertOpen('capability-unavailable');
          signal?.throwIfAborted();
          if (this.#runtimes.get(config.botId) !== runtime) {
            const error = new Error('consumer-unavailable');
            error.code = 'consumer-unavailable';
            throw error;
          }
          const current = this.#requireBot(config.botId);
          if (current.consumerMode !== 'external-consumer'
            || current.appId !== config.appId
            || current.secretRef !== config.secretRef
            || current.ownerUserOpenid !== config.ownerUserOpenid) {
            const error = new Error('account-changed');
            error.code = 'account-changed';
            throw error;
          }
          return current;
        };
        // Pin the active registration before queuing. A release must not
        // forward this event to a different consumer or trigger a token call.
        assertCurrent();
        const lease = this.#inboundConsumers.signalFor(config.botId, accountFingerprint(config));
        const deliverySignal = signal ? AbortSignal.any([lease, signal]) : lease;
        const evidence = await this.#withBotTransition(config.botId, async () => {
          const current = assertCurrent();
          const account = await this.#deliveryAccount(current, deliverySignal);
          assertCurrent();
          return normalizeExternalText(event, { botId: current.botId,
            appId: current.appId, fingerprint: account.fingerprint });
        });
        // Never hold the account queue across application work: onEvent may
        // await a checked reply, and stop must be able to abort its signal.
        assertCurrent();
        if (evidence === null) return { accepted: true, ignored: true };
        const result = await this.#inboundConsumers.accept(config.botId, evidence, deliverySignal);
        assertCurrent();
        return result;
      },
    }));
    if (!runtime || typeof runtime.start !== 'function' || typeof runtime.stop !== 'function') {
      throw new TypeError('createRuntime returned an invalid QQ runtime');
    }
    this.#runtimes.set(config.botId, runtime);
    try {
      await runtime.start();
    } catch (error) {
      // Keep a refused session's retry budget and cached token across sweeps.
      if (runtime.sessionRetryAt != null) throw error;
      await runtime.stop().catch(() => undefined);
      this.#runtimes.delete(config.botId);
      throw error;
    }
  }

  async #stopRuntime(botId) {
    const runtime = this.#runtimes.get(botId);
    this.#runtimes.delete(botId);
    await runtime?.stop().catch((error) => {
      this.#logger.warn?.(`[dsh-im:qq] bot ${botId} failed to stop cleanly:`, extractConnectionEvidence(error).details);
    });
  }

  #requireBot(botId) {
    const config = this.#configStore.get(botId);
    if (!config) throw new Error('Unknown QQ bot');
    return config;
  }

  #assertOpen(code) {
    if (this.#closed) {
      const error = new Error('QQ controller is closed');
      if (code) error.code = code;
      throw error;
    }
  }

  async #resolveSecret(ref) {
    const result = await atConnectionStage('credential.read', () => this.#credentials.resolve(ref), 'credential-store');
    return cleanString(result?.value);
  }

  async #restoreCredential(ref, previous) {
    if (previous?.value) await atConnectionStage('credential.save', () => this.#credentials.set(ref, previous.value), 'credential-store').catch(() => undefined);
    else await atConnectionStage('credential.remove', () => this.#credentials.unset(ref), 'credential-store').catch(() => undefined);
  }

  #withBotTransition(botId, operation) {
    const previous = this.#transitions.get(botId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const settled = current.finally(() => {
      if (this.#transitions.get(botId) === settled) this.#transitions.delete(botId);
    });
    this.#transitions.set(botId, settled);
    return settled;
  }

  #touch() {
    this.#revision += 1;
  }
}
