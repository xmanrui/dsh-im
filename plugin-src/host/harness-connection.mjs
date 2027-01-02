import { getDeliverySyncSettingsStore } from '../../src/channels/shared/delivery-sync-settings-store.mjs';
import { modernHarnessApi } from './modern-harness-api.mjs';
import { rootScope } from './root-scope.mjs';

/** Connect to this Host directly unless an external Harness URL was configured. */
export function harnessConnection(ctx, config = {}, { competitiveApprovals = false } = {}) {
  if (config.harnessBaseUrl !== undefined) {
    return { baseUrl: new URL(config.harnessBaseUrl), deliverySyncStore: getDeliverySyncSettingsStore(config) };
  }
  const apiProxy = modernHarnessApi(ctx, { deliveryService: config.deliveryService });
  return {
    apiProxy,
    deliverySyncStore: getDeliverySyncSettingsStore(config),
    competitiveApprovals,
    // Cordis child contexts share one root; different Hosts must not share
    // ownership of pending questions and approvals.
    interactionScope: rootScope(ctx),
  };
}
