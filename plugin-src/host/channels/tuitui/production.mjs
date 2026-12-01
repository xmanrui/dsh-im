import { TuituiConfigStore } from '../../../../src/channels/tuitui/config-store.mjs';
import { TuituiHarnessClient } from '../../../../src/channels/tuitui/harness-client.mjs';
import { TuituiStateStore } from '../../../../src/channels/tuitui/state-store.mjs';
import { TuituiController } from '../../../../src/channels/tuitui/tuitui-controller.mjs';
import { TuituiRuntime } from '../../../../src/channels/tuitui/tuitui-runtime.mjs';
import { createAccessPolicy } from '../../../../src/channels/shared/access-policy.mjs';
import { createTokenProductionController } from '../shared/production.mjs';

/**
 * Tuitui fails closed: a fresh bot may talk to nobody until the reader opens
 * the access settings and adds both the direct users and the groups it may
 * answer in. The runtime additionally requires `at_me === true` in groups.
 */
function denyAllAccessPolicy() {
  return createAccessPolicy();
}

export function createProductionController(ctx, config = {}, internals = {}) {
  return createTokenProductionController(ctx, config, internals, {
    channel: 'tuitui',
    ConfigStore: TuituiConfigStore,
    StateStore: TuituiStateStore,
    HarnessClient: TuituiHarnessClient,
    Controller: TuituiController,
    Runtime: TuituiRuntime,
    initialAccessPolicyForBot: denyAllAccessPolicy,
  });
}
