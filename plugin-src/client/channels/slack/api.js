import { TOKEN_BOT_ENDPOINTS, createTokenChannelApi } from '../shared/token-api.js';
import {
  SLACK_BOT_MESSAGE_ACCESS_ENDPOINT,
  safeNormalizeSlackBotMessageAccess,
} from '../../../../src/channels/slack/bot-message-access.mjs';

export const SLACK_RPC_CHANNEL = '/slack';
export const SLACK_ENDPOINTS = Object.freeze({
  ...TOKEN_BOT_ENDPOINTS,
  setBotMessageAccess: SLACK_BOT_MESSAGE_ACCESS_ENDPOINT,
});

const api = createTokenChannelApi('Slack', ' Socket Mode 长连接', {
  normalizeBotExtension: (value) => ({
    botMessageAccess: safeNormalizeSlackBotMessageAccess(value.botMessageAccess),
  }),
});

export const unwrapRpcResult = api.unwrapRpcResult;
export const normalizeSnapshot = api.normalizeSnapshot;
export const presentError = api.presentError;
export { api as slackClientApi };
