import { networkInterfaces } from 'node:os';

export const RULIU_CALLBACK_PATH_PREFIX = '/dsh-im-ruliu';
export const RULIU_DEFAULT_CALLBACK_PORT = 30988;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 如流服务器能访问到的本机 IPv4；跳过回环、链路本地和常见虚拟网桥。 */
export function pickLanIPv4(interfaces = networkInterfaces()) {
  const candidates = [];
  for (const [name, addresses] of Object.entries(interfaces ?? {})) {
    if (/^(docker|br-|veth|virbr|vmnet|tun|tap)/u.test(name)) continue;
    for (const address of addresses ?? []) {
      if (address?.family !== 'IPv4' || address.internal === true) continue;
      const ip = String(address.address ?? '');
      if (ip === '' || ip.startsWith('169.254.')) continue;
      let rank = 3;
      if (ip.startsWith('10.')) rank = 0;
      else if (ip.startsWith('192.168.')) rank = 1;
      else if (/^172\.(1[6-9]|2\d|3[01])\./u.test(ip)) rank = 2;
      candidates.push({ ip, rank });
    }
  }
  candidates.sort((left, right) => left.rank - right.rank);
  return candidates[0]?.ip ?? '';
}

export function validCallbackPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

/**
 * Validate a user-supplied callback base URL, e.g. http://10.0.0.5:30988.
 * A path prefix is allowed (reverse proxy), but credentials, query and fragment
 * are not.
 */
export function normalizeCallbackBaseUrl(value) {
  const raw = clean(value);
  if (raw === '') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('回调基址必须是有效的 HTTP 或 HTTPS 地址。');
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new TypeError('回调基址必须使用 HTTP 或 HTTPS，且不包含用户名、密码、查询参数或片段。');
  }
  return raw.replace(/\/+$/u, '');
}

export function ruliuCallbackPath(botId) {
  return `${RULIU_CALLBACK_PATH_PREFIX}/${encodeURIComponent(String(botId))}`;
}

/**
 * Resolve the full callback URL Ruliu should POST to.
 *
 * Precedence: explicit callbackBaseUrl, then LAN IPv4 + callback port. Hosts
 * reachable through a proxy should always set callbackBaseUrl.
 */
export function resolveRuliuCallbackUrl({
  callbackBaseUrl,
  callbackListenPort = RULIU_DEFAULT_CALLBACK_PORT,
  botId,
  interfaces,
} = {}) {
  const base = normalizeCallbackBaseUrl(callbackBaseUrl);
  if (base !== null) return `${base}${ruliuCallbackPath(botId)}`;
  const ip = pickLanIPv4(interfaces);
  if (ip === '') return null;
  const port = validCallbackPort(callbackListenPort) ? callbackListenPort : RULIU_DEFAULT_CALLBACK_PORT;
  return `http://${ip}:${port}${ruliuCallbackPath(botId)}`;
}
