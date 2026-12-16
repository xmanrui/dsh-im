import { TokenBotController } from '../shared/token-bot-controller.mjs';
import {
  deriveRuliuBotIdentity,
  maskRuliuBotId,
} from './config-store.mjs';
import { RULIU_DESCRIPTOR } from './ruliu-bridge.mjs';
import { parseRuliuCredential } from './credentials.mjs';
import { RuliuApi } from './ruliu-api.mjs';
import {
  RULIU_DEFAULT_CALLBACK_PORT,
  resolveRuliuCallbackUrl,
} from './callback-url.mjs';

export async function inspectRuliuCredential(value, {
  createApi = (options) => new RuliuApi(options),
} = {}) {
  const credential = parseRuliuCredential(value);
  const api = createApi({ ...credential, logger: { warn() {}, debug() {} } });
  await api.getAccessToken();
  return {
    platformId: `${credential.appKey}:${credential.agentId ?? ''}`,
    name: credential.agentId ? `如流 ${credential.agentId}` : '如流机器人',
  };
}

export class RuliuController extends TokenBotController {
  #credentials;
  #configStore;
  #callbackBaseUrl;
  #callbackListenPort;
  #callbackFetchImpl;
  #transport;

  constructor(options) {
    super({
      ...options,
      descriptor: RULIU_DESCRIPTOR,
      inspectToken: options.inspectToken ?? inspectRuliuCredential,
      deriveIdentity: options.deriveIdentity ?? deriveRuliuBotIdentity,
      maskPlatformId: options.maskPlatformId ?? maskRuliuBotId,
    });
    this.#credentials = options.credentials;
    this.#configStore = options.configStore;
    this.#callbackBaseUrl = options.callbackBaseUrl ?? '';
    this.#callbackListenPort = options.callbackListenPort ?? RULIU_DEFAULT_CALLBACK_PORT;
    this.#callbackFetchImpl = options.callbackFetchImpl;
    this.#transport = options.transport === 'websocket' ? 'websocket' : 'webhook';
  }

  #callbackUrlFor(botId) {
    return resolveRuliuCallbackUrl({
      callbackBaseUrl: this.#callbackBaseUrl,
      callbackListenPort: this.#callbackListenPort,
      botId,
    }) ?? '';
  }

  status() {
    const snapshot = super.status();
    return {
      ...snapshot,
      bots: snapshot.bots.map((bot) => ({
        ...bot,
        transport: this.#transport,
        callbackUrl: this.#transport === 'websocket' ? '' : this.#callbackUrlFor(bot.botId),
      })),
    };
  }

  async registerCallback(botId) {
    if (this.#transport === 'websocket') {
      const error = new Error('当前为如流长连接模式，无需注册回调地址。');
      error.code = 'ruliu-callback-unavailable';
      throw error;
    }
    const config = this.#configStore?.get(botId);
    if (!config) {
      const error = new Error('找不到要注册回调的如流机器人。');
      error.code = 'ruliu-bot-not-found';
      throw error;
    }
    const bot = super.status().bots.find((entry) => entry.botId === botId);
    if (!bot?.connected) {
      const error = new Error('如流机器人尚未连接，请先重试连接。');
      error.code = 'ruliu-bot-not-connected';
      throw error;
    }
    const stored = await this.#credentials.resolve(config.tokenRef);
    const raw = typeof stored?.value === 'string' ? stored.value.trim() : '';
    if (raw === '') {
      const error = new Error('缺少如流应用凭证，请移除后重新接入。');
      error.code = 'ruliu-missing-credentials';
      throw error;
    }
    const credential = parseRuliuCredential(raw);
    const callbackUrl = resolveRuliuCallbackUrl({
      callbackBaseUrl: this.#callbackBaseUrl,
      callbackListenPort: this.#callbackListenPort,
      botId,
    });
    if (callbackUrl === null) {
      const error = new Error('无法推导如流回调地址，请在插件配置中设置 ruliu.callbackBaseUrl。');
      error.code = 'ruliu-callback-url-unavailable';
      throw error;
    }
    const api = new RuliuApi({
      ...credential,
      ...(this.#callbackFetchImpl ? { fetchImpl: this.#callbackFetchImpl } : {}),
    });
    const result = await api.registerCallback({
      callbackUrl,
      checkToken: credential.checkToken,
      encodingAESKey: credential.encodingAESKey,
    });
    if (!result.ok) {
      const error = new Error(`如流回调注册失败：${result.message}`);
      error.code = 'ruliu-callback-register-failed';
      throw error;
    }
    return {
      ...this.status(),
      callbackRegistration: { url: callbackUrl, ok: true },
    };
  }
}
