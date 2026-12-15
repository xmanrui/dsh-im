import { RuliuCallbackServer } from '../../../../src/channels/ruliu/callback-server.mjs';
import { RuliuConfigStore } from '../../../../src/channels/ruliu/config-store.mjs';
import { RuliuController } from '../../../../src/channels/ruliu/controller.mjs';
import { RuliuHarnessClient } from '../../../../src/channels/ruliu/harness-client.mjs';
import { RuliuRuntime } from '../../../../src/channels/ruliu/runtime.mjs';
import { RuliuStateStore } from '../../../../src/channels/ruliu/state-store.mjs';
import { RULIU_DEFAULT_CALLBACK_PORT } from '../../../../src/channels/ruliu/callback-url.mjs';
import { createTokenProductionController } from '../shared/production.mjs';

export async function createProductionController(ctx, config = {}, internals = {}) {
  const callbackListenPort = config.callbackListenPort ?? RULIU_DEFAULT_CALLBACK_PORT;
  const callbackBaseUrl = config.callbackBaseUrl ?? '';
  const transport = config.transport === 'websocket' ? 'websocket' : 'webhook';
  const wsGateway = typeof config.wsGateway === 'string' && config.wsGateway.trim()
    ? config.wsGateway.trim() : 'infoflow-open-gateway.baidu.com';
  const baseLogger = typeof ctx.logger === 'function' ? ctx.logger('dsh-im:ruliu') : (ctx.logger ?? console);
  const callbackServer = internals.callbackServer ?? new RuliuCallbackServer({
    host: config.callbackListenHost ?? '0.0.0.0',
    port: callbackListenPort,
    logger: baseLogger,
  });
  const production = await createTokenProductionController(ctx, config, internals, {
    channel: 'ruliu',
    ConfigStore: RuliuConfigStore,
    StateStore: RuliuStateStore,
    HarnessClient: RuliuHarnessClient,
    Controller: RuliuController,
    Runtime: RuliuRuntime,
    runtimeOptions: () => ({
      callbackServer,
      callbackListenPort,
      callbackBaseUrl,
      autoRegisterCallback: config.autoRegisterCallback ?? true,
      messageFormat: config.messageFormat ?? 'text',
      transport,
      wsGateway,
      ...(internals.createRuliuApi ? { createApi: internals.createRuliuApi } : {}),
      ...(internals.createWebSocketClient ? { createWebSocketClient: internals.createWebSocketClient } : {}),
    }),
    controllerOptions: {
      callbackBaseUrl,
      callbackListenPort,
      transport,
      ...(internals.callbackFetchImpl ? { callbackFetchImpl: internals.callbackFetchImpl } : {}),
    },
  });
  return {
    ...production,
    async close() {
      try {
        await production.close();
      } finally {
        await callbackServer.stop().catch(() => undefined);
      }
    },
  };
}
