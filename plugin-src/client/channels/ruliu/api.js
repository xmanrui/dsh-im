import { TOKEN_BOT_ENDPOINTS, createTokenChannelApi } from '../shared/token-api.js';

export const RULIU_RPC_CHANNEL = '/ruliu';
export const RULIU_ENDPOINTS = Object.freeze({
  ...TOKEN_BOT_ENDPOINTS,
  registerCallback: 'bot.callback.register',
});

const api = createTokenChannelApi('如流', ' 开放平台连接', {
  normalizeBotExtension: (value) => ({
    callbackUrl: typeof value.callbackUrl === 'string' ? value.callbackUrl : '',
    transport: typeof value.transport === 'string' ? value.transport : '',
  }),
});

export { api as ruliuClientApi };
export const unwrapRpcResult = api.unwrapRpcResult;
export const normalizeSnapshot = api.normalizeSnapshot;
export const presentError = api.presentError;
