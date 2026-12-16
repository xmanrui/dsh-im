import { createConnectionDiagnostics, diagnosticRpcResult } from '../../../../src/channels/shared/connection-error.mjs';
import { createTokenBotRpcHandler, TOKEN_BOT_ENDPOINTS } from '../shared/rpc.mjs';
import { registerManagementRpc } from '../../../management-rpc.mjs';
import { resolveRpcAuthority } from '../../rpc-authority.mjs';

export const RULIU_RPC_CHANNEL = '/ruliu';
export const RULIU_ENDPOINTS = Object.freeze({
  ...TOKEN_BOT_ENDPOINTS,
  registerCallback: 'bot.callback.register',
});
export const RULIU_RPC_ENDPOINTS = Object.freeze(Object.values(RULIU_ENDPOINTS));

function validBotId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

export function createRuliuRpcHandler(controller) {
  const diagnostics = controller.diagnostics ?? createConnectionDiagnostics({ channel: 'ruliu' });
  const tokenHandler = createTokenBotRpcHandler(controller, { channel: 'Ruliu' });
  return async (endpoint, payload, signal) => {
    if (endpoint === RULIU_ENDPOINTS.registerCallback) {
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).some((key) => key !== 'botId')
        || !validBotId(payload.botId)) {
        return {
          ok: false,
          error: { code: 'bad-request', message: 'bot.callback.register requires a botId.' },
        };
      }
      if (typeof controller.registerCallback !== 'function') {
        return {
          ok: false,
          error: { code: 'ruliu-callback-register-unavailable', message: '当前如流渠道不支持注册回调。' },
        };
      }
      try {
        return { ok: true, value: await controller.registerCallback(payload.botId) };
      } catch (error) {
        return diagnosticRpcResult(diagnostics, error, {
          ok: false,
          error: {
            code: error?.code ?? 'ruliu-callback-register-failed',
            message: error?.message ?? '如流回调注册失败。',
          },
        }, { operation: endpoint, botId: payload.botId });
      }
    }
    return tokenHandler(endpoint, payload, signal);
  };
}

export function installRuliuRpc(ctx, controller, authority) {
  return registerManagementRpc(
    ctx,
    RULIU_RPC_CHANNEL,
    createRuliuRpcHandler(controller),
    { authority: resolveRpcAuthority(authority) },
  );
}
