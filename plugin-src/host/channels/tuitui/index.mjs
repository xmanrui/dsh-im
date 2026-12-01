import { createProductionController } from './production.mjs';
import { createTuituiRpcHandler, installTuituiRpc, TUITUI_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel } from '../shared/startup.mjs';

export const name = 'dsh-im-tuitui-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

export async function apply(ctx, config = {}) {
  if (config?.controller) {
    return installTuituiRpc(ctx, config.controller, config.rpcAuthority);
  }
  return installProductionChannel(ctx, config, {
    channel: 'tuitui',
    rpcChannel: TUITUI_RPC_CHANNEL,
    createProduction: () => createProductionController(ctx, config, config.internals ?? {}),
    createHandler: controller => createTuituiRpcHandler(controller),
  });
}

export function createTuituiHostPlugin(config) {
  return Object.freeze({ name, inject, apply: (ctx) => apply(ctx, config) });
}

export { createProductionController } from './production.mjs';
export {
  SET_AGENT_REPORT_ENDPOINT,
  TUITUI_ENDPOINTS,
  TUITUI_RPC_CHANNEL,
  TUITUI_RPC_ENDPOINTS,
  createTuituiRpcHandler,
  installTuituiRpc,
} from './rpc.mjs';
export { TuituiController } from '../../../../src/channels/tuitui/tuitui-controller.mjs';
export { TuituiRuntime } from '../../../../src/channels/tuitui/tuitui-runtime.mjs';
