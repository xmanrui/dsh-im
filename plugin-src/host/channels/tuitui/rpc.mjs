import { registerManagementRpc } from '../../../management-rpc.mjs';
import { TOKEN_BOT_ENDPOINTS, createTokenBotRpcHandler } from '../shared/rpc.mjs';
import { resolveRpcAuthority } from '../../rpc-authority.mjs';

export const TUITUI_RPC_CHANNEL = '/tuitui';

/** `client.agent` step reporting: off by default, toggled per bot. */
export const SET_AGENT_REPORT_ENDPOINT = 'bot.agent-report.set';

export const TUITUI_ENDPOINTS = Object.freeze({
  ...TOKEN_BOT_ENDPOINTS,
  setAgentReport: SET_AGENT_REPORT_ENDPOINT,
});
export const TUITUI_RPC_ENDPOINTS = Object.freeze(Object.values(TUITUI_ENDPOINTS));

const BIND_PAYLOAD_KEYS = ['appId', 'appSecret'];
// App ID identifies the bot and may be shown; only the secret halves are redacted.
const SECRET_KEYS = new Set(['token', 'appSecret', 'appSecretRef', 'secretRef', 'secret']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, allowed) {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

// Same shape the shared token handler accepts, so a bot id that passes here
// is never rejected by the endpoints this handler delegates to.
function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validBindPayload(payload) {
  return exactKeys(payload, BIND_PAYLOAD_KEYS)
    && typeof payload.appId === 'string' && payload.appId.trim() !== ''
    && typeof payload.appSecret === 'string' && payload.appSecret.trim() !== ''
    && payload.appId.length + payload.appSecret.length <= 4_096;
}

function validAgentReportPayload(payload) {
  return exactKeys(payload, ['botId', 'enabled'])
    && validId(payload.botId) && typeof payload.enabled === 'boolean';
}

/** The credential pair is never echoed back to the renderer. */
function withoutSecrets(value) {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!isRecord(value)) return value;
  const safe = {};
  for (const [key, child] of Object.entries(value)) {
    if (!SECRET_KEYS.has(key)) safe[key] = withoutSecrets(child);
  }
  return safe;
}

export function createTuituiRpcHandler(controller) {
  const shared = createTokenBotRpcHandler(controller, { channel: 'Tuitui' });
  return async (endpoint, payload, signal) => {
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } };
    }
    // The renderer collects two fields; the shared token slot carries the pair
    // as `appId:appSecret`, so the credential never needs a second ref scheme.
    if (endpoint === TUITUI_ENDPOINTS.bindCredentials) {
      if (!validBindPayload(payload)) {
        return {
          ok: false,
          error: { code: 'bad-request', message: 'bot.bind-credentials requires App ID and App Secret.' },
        };
      }
      const result = await shared(endpoint, { token: `${payload.appId.trim()}:${payload.appSecret.trim()}` }, signal);
      return result.ok ? { ...result, value: withoutSecrets(result.value) } : result;
    }
    if (endpoint !== SET_AGENT_REPORT_ENDPOINT) return shared(endpoint, payload, signal);
    if (!validAgentReportPayload(payload)) {
      return {
        ok: false,
        error: { code: 'bad-request', message: 'bot.agent-report.set requires a botId and enabled=true/false.' },
      };
    }
    try {
      if (typeof controller.setAgentReport !== 'function') {
        throw new Error('Agent report update is unavailable');
      }
      const value = await controller.setAgentReport(payload.botId, payload.enabled);
      return signal?.aborted
        ? { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } }
        : { ok: true, value: withoutSecrets(value) };
    } catch {
      return {
        ok: false,
        error: { code: 'tuitui-operation-failed', message: '推推操作失败，请稍后重试。' },
      };
    }
  };
}

export function installTuituiRpc(ctx, controller, authority) {
  return registerManagementRpc(ctx,
    TUITUI_RPC_CHANNEL,
    createTuituiRpcHandler(controller),
    { authority: resolveRpcAuthority(authority) },
  );
}
