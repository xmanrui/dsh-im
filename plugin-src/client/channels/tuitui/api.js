import { TOKEN_BOT_ENDPOINTS, createTokenChannelApi } from '../shared/token-api.js';

export const TUITUI_RPC_CHANNEL = '/tuitui';

/** Mirrors the Host endpoint table; agent step reporting is Tuitui-only. */
export const SET_AGENT_REPORT_ENDPOINT = 'bot.agent-report.set';

export const TUITUI_ENDPOINTS = Object.freeze({
  ...TOKEN_BOT_ENDPOINTS,
  setAgentReport: SET_AGENT_REPORT_ENDPOINT,
});

const api = createTokenChannelApi('Tuitui', 'WebSocket 长连接', {
  // Absent means off: the host only reports steps when the reader opted in.
  normalizeBotExtension: (value) => ({ agentReport: value.agentReport === true }),
});

export const unwrapRpcResult = api.unwrapRpcResult;
export const normalizeSnapshot = api.normalizeSnapshot;
export const presentError = api.presentError;
export { api as tuituiClientApi };
