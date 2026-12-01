import { t } from '../shared/i18n.mjs';
import {
  deriveTokenBotIdentity,
  maskPlatformId,
  TokenBotConfigStore,
} from '../shared/token-config-store.mjs';

const IDENTITY_OPTIONS = Object.freeze({
  botPrefix: 'tuitui',
  tokenRefPrefix: 'DSH_TUITUI_CREDENTIAL',
});

export function deriveTuituiBotIdentity(platformId) {
  return deriveTokenBotIdentity(platformId, IDENTITY_OPTIONS);
}

export function maskTuituiBotId(platformId) {
  return maskPlatformId(platformId, t('推推'));
}

/**
 * Per-bot settings. Only `agentReport` exists today: every other shared token
 * setting (thinking traces, cadence, send limit) describes streaming behaviour
 * this channel does not have.
 *
 * An absent field stays absent; an explicit boolean is stored as given, so a
 * later default flip never silently changes an existing bot.
 */
function normalizeTuituiBotExtension(value) {
  if (!Object.hasOwn(value, 'agentReport')) return {};
  return { agentReport: value.agentReport === true };
}

export class TuituiConfigStore extends TokenBotConfigStore {
  constructor(path) {
    super(path, {
      channel: 'Tuitui',
      ...IDENTITY_OPTIONS,
      normalizeBotExtension: normalizeTuituiBotExtension,
    });
  }

  save(value) {
    // Shared credential binding rebuilds the base config; keep this bot's
    // extension fields when the caller omitted them.
    return super.save({
      ...value,
      agentReport: value?.agentReport === undefined
        ? this.get(value?.botId)?.agentReport
        : value.agentReport,
    });
  }
}
