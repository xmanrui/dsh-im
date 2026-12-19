const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';

/** Validate QQ AppID/AppSecret and confirm the credentials still authenticate the app. */
export async function verifyQqApp({
  appId,
  appSecret,
  signal,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!appId || !appSecret) throw new Error('QQ credentials are incomplete');
  if (typeof fetchImpl !== 'function') throw new TypeError('QQ verification requires fetch');
  const requestSignal = () => {
    const deadline = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  };
  signal?.throwIfAborted();
  const response = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
    signal: requestSignal(),
  });
  if (!response.ok) throw new Error(`QQ authentication failed: HTTP ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('QQ authentication returned a non-JSON response');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.access_token !== 'string' || !body.access_token) {
    throw new Error('QQ authentication returned no access token');
  }
  return Object.freeze({ appId, name: null });
}
