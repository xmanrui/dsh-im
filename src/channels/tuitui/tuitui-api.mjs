import { TuituiBotClient } from '@qihoo/tuitui-bot-sdk';

/** Matches the Host RPC's own cap on the combined credential. */
const CREDENTIAL_MAX_LENGTH = 4_096;

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Split the single stored credential (`appId:appSecret`) the Host RPC builds
 * from the two form fields. The secret may itself contain `:`, so only the
 * first separator splits.
 */
export function parseTuituiCredential(token) {
  const value = cleanString(token);
  if (!value || value.length > CREDENTIAL_MAX_LENGTH) return null;
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) return null;
  const appId = value.slice(0, separator).trim();
  const appSecret = value.slice(separator + 1).trim();
  if (!appId || !appSecret) return null;
  return Object.freeze({ appId, appSecret });
}

export function tuituiCredentialToken({ appId, appSecret } = {}) {
  const id = cleanString(appId);
  const secret = cleanString(appSecret);
  if (!id || !secret) return null;
  const token = `${id}:${secret}`;
  return token.length <= CREDENTIAL_MAX_LENGTH ? token : null;
}

export function createTuituiClient(credential, {
  apiBaseUrl,
  websocketBaseUrl,
  fetchWithSSRF,
  logger,
} = {}) {
  return new TuituiBotClient(credential.appId, credential.appSecret, {
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(websocketBaseUrl ? { websocketBaseUrl } : {}),
    ...(fetchWithSSRF ? { fetchWithSSRF } : {}),
    ...(logger ? { logger } : {}),
  });
}

/**
 * Verify the pair and read the bot's own identity.
 *
 * `platformId` is the App ID, not the account: it is what the owner typed, it
 * survives a secret rotation, and it keeps the derived botId stable. The
 * account is kept as `username` because Tuitui addresses people by it.
 */
export async function inspectTuituiToken(token, { createClient = createTuituiClient } = {}) {
  const credential = parseTuituiCredential(token);
  if (!credential) {
    const error = new TypeError('推推 App ID 与 App Secret 无效。');
    error.code = 'invalid-credential';
    throw error;
  }
  const client = createClient(credential);
  const info = await client.property.info();
  const account = cleanString(info?.account);
  if (!account) {
    const error = new Error('推推未返回机器人账号。');
    error.code = 'invalid-identity';
    throw error;
  }
  return {
    platformId: credential.appId,
    name: cleanString(info?.name) ?? account,
    username: account,
  };
}
