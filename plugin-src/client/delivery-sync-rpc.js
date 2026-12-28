import { normalizeDeliverySyncSettings } from '../../src/channels/shared/delivery-sync-settings.mjs';

/**
 * Management channel serving these endpoints. Separate from the loopback-only
 * `/dsh-im-settings` so the page also works when the dashboard is opened
 * through its own domain.
 */
export const DELIVERY_SYNC_SETTINGS_RPC_CHANNEL = '/dsh-im-delivery-sync';

export const DELIVERY_SYNC_SETTINGS_ENDPOINTS = Object.freeze({
  get: 'settings.delivery-sync.get',
  set: 'settings.delivery-sync.set',
  getLanguage: 'settings.language.get',
  setLanguage: 'settings.language.set',
});

export function unwrapDeliverySyncResult(result) {
  if (result?.ok === true) return result.value;
  if (result?.ok === false) {
    const error = new Error(result.error?.message || '无法读取或保存会话同步设置，请稍后重试。');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}

export async function readDeliverySyncSettings(rpcCall, signal) {
  if (typeof rpcCall !== 'function') throw new Error('投递同步设置通道不可用。');
  const settings = normalizeDeliverySyncSettings(
    unwrapDeliverySyncResult(await rpcCall(DELIVERY_SYNC_SETTINGS_ENDPOINTS.get, {}, signal)),
  );
  if (!settings) throw new Error('会话同步设置返回了无法识别的响应。');
  return settings;
}
