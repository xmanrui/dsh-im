import { TokenBotController } from '../shared/token-bot-controller.mjs';
import {
  deriveTuituiBotIdentity,
  maskTuituiBotId,
} from './config-store.mjs';
import { inspectTuituiToken, tuituiCredentialToken } from './tuitui-api.mjs';
import { TUITUI_DESCRIPTOR } from './tuitui-bridge.mjs';

export class TuituiController extends TokenBotController {
  #configStore;

  constructor(options) {
    super({
      ...options,
      descriptor: TUITUI_DESCRIPTOR,
      inspectToken: options.inspectToken ?? inspectTuituiToken,
      deriveIdentity: deriveTuituiBotIdentity,
      maskPlatformId: maskTuituiBotId,
    });
    this.#configStore = options.configStore;
  }

  /**
   * The Host RPC already joins the two form fields into `appId:appSecret`; the
   * pair is accepted here too so a direct caller needs no knowledge of that.
   */
  async bindCredentials(payload = {}) {
    const token = typeof payload?.token === 'string'
      ? payload.token
      : tuituiCredentialToken(payload);
    if (!token) throw new TypeError('推推 App ID 与 App Secret 无效。');
    return super.bindCredentials({ token });
  }

  status() {
    const snapshot = super.status();
    return {
      ...snapshot,
      bots: snapshot.bots.map((bot) => ({
        ...bot,
        // Absent means off: only an explicit true opts the bot into reporting.
        agentReport: this.#configStore.get(bot.botId)?.agentReport === true,
      })),
    };
  }

  /**
   * Persist the per-bot switch. The runtime reads it once at construction, so
   * this goes through updateBotConfig to restart the bot into the new setting.
   */
  async setAgentReport(botId, enabled) {
    return this.updateBotConfig(botId, (config) => ({
      ...config,
      agentReport: enabled === true,
    }));
  }
}
