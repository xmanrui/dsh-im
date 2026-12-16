import {
  deriveTokenBotIdentity,
  maskPlatformId,
  TokenBotConfigStore,
} from '../shared/token-config-store.mjs';

const IDENTITY_OPTIONS = Object.freeze({
  botPrefix: 'ruliu',
  tokenRefPrefix: 'DSH_RULIU_CREDENTIAL',
});

export function deriveRuliuBotIdentity(platformId) {
  return deriveTokenBotIdentity(platformId, IDENTITY_OPTIONS);
}

export function maskRuliuBotId(platformId) {
  return maskPlatformId(platformId, '如流机器人');
}

export class RuliuConfigStore extends TokenBotConfigStore {
  constructor(path) {
    super(path, { channel: 'Ruliu', ...IDENTITY_OPTIONS });
  }
}
