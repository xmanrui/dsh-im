import { DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';

const BAILEYS_VERSION_URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';

function validVersion(version) {
  return Array.isArray(version) && version.length === 3
    && version.every((part) => Number.isSafeInteger(part) && part >= 0)
    && version[0] > 0;
}

export async function resolveWhatsappWebVersion({
  live = false,
  signal,
  fallbackVersion = DEFAULT_CONNECTION_CONFIG.version,
  logger = console,
  fetchImpl = globalThis.fetch,
  fetchWebVersion = fetchLatestWaWebVersion,
  timeoutMs = 5_000,
} = {}) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    let version;
    if (live) {
      const result = await fetchWebVersion({ signal: requestSignal });
      // Baileys returns its bundled version on failure instead of throwing.
      if (result.isLatest === true) version = result.version;
    } else {
      // rc14's fetchLatestBaileysVersion drops options.signal. Read the same
      // upstream source directly so cancellation and the timeout also work here.
      const response = await fetchImpl(BAILEYS_VERSION_URL, { signal: requestSignal });
      if (!response.ok) throw new Error(`Version lookup failed (${response.status})`);
      const match = (await response.text()).match(/const version\s*=\s*\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/);
      if (match) version = match.slice(1).map(Number);
    }
    requestSignal.throwIfAborted();
    if (!validVersion(version)) throw new Error('Version lookup returned no valid current version');
    logger.info?.(`[dsh-im:whatsapp] Web version ${version.join('.')} (source: ${live ? 'wa-web' : 'baileys'})`);
    return version;
  } catch {
    // Cancellation must not silently fall back and open a socket afterwards.
    signal?.throwIfAborted();
    logger.warn?.(`[dsh-im:whatsapp] Web version lookup failed; using fallback ${fallbackVersion.join('.')}`);
    return fallbackVersion;
  }
}
