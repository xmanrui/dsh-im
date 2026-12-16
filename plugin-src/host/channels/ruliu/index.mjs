import { createProductionController } from './production.mjs';
import { createRuliuRpcHandler, installRuliuRpc, RULIU_RPC_CHANNEL } from './rpc.mjs';
import { installProductionChannel } from '../shared/startup.mjs';

export const name = 'dsh-im-ruliu-host';
export const inject = ['connection', 'credentials', 'typertGateway'];

export async function apply(ctx, config = {}) {
  if (config?.controller) {
    return installRuliuRpc(ctx, config.controller, config.rpcOptions, config.rpcAuthority);
  }
  return installProductionChannel(ctx, config, {
    channel: 'ruliu',
    rpcChannel: RULIU_RPC_CHANNEL,
    createProduction: () => createProductionController(ctx, config, config.internals),
    createHandler: (controller) => createRuliuRpcHandler(controller),
  });
}

export function createRuliuHostPlugin(config) {
  return Object.freeze({ name, inject, apply: (ctx) => apply(ctx, config) });
}

export { createProductionController } from './production.mjs';
export {
  RULIU_ENDPOINTS,
  RULIU_RPC_CHANNEL,
  RULIU_RPC_ENDPOINTS,
  createRuliuRpcHandler,
  installRuliuRpc,
} from './rpc.mjs';
