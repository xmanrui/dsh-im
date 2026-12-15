const DEFAULT_API_HOST = 'https://api.im.baidu.com';

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function credentialError(message, code = 'ruliu-invalid-credentials') {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function base64UrlDecode(value) {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

export function validEncodingAesKey(value) {
  const raw = clean(value);
  if (raw === '' || !/^[A-Za-z0-9+/_-]+={0,2}$/u.test(raw)) return false;
  const length = base64UrlDecode(raw).length;
  return length === 16 || length === 24 || length === 32;
}

export function normalizeApiHost(value) {
  const raw = clean(value);
  if (raw === '') return DEFAULT_API_HOST;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw credentialError('如流 API 地址必须是有效的 HTTP 或 HTTPS 地址。', 'ruliu-invalid-api-host');
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw credentialError('如流 API 地址必须使用 HTTP 或 HTTPS，且不包含用户名、密码、查询参数或片段。', 'ruliu-invalid-api-host');
  }
  return raw.replace(/\/+$/u, '');
}

function normalizeAgentId(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw credentialError('如流 Agent ID 必须是正整数，或留空。');
    return String(value);
  }
  const raw = clean(value);
  if (raw === '') return null;
  if (!/^\d{1,20}$/u.test(raw)) throw credentialError('如流 Agent ID 必须是正整数，或留空。');
  return raw;
}

export function parseRuliuCredential(value) {
  let data = value;
  if (typeof value === 'string') {
    try {
      data = JSON.parse(value);
    } catch {
      throw credentialError('如流应用凭证格式不正确，请重新填写。');
    }
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw credentialError('如流应用凭证格式不正确，请重新填写。');
  }
  const appKey = clean(data.appKey);
  const appSecret = clean(data.appSecret);
  const checkToken = clean(data.checkToken);
  const encodingAESKey = clean(data.encodingAESKey);
  if (appKey === '' || appKey.length > 256) throw credentialError('请填写如流应用的 AppKey。');
  if (appSecret === '' || appSecret.length > 512) throw credentialError('请填写如流应用的 AppSecret。');
  if (checkToken === '' || checkToken.length > 256) {
    throw credentialError('请填写如流开放平台「接收消息服务器」的 Check Token。');
  }
  if (!validEncodingAesKey(encodingAESKey)) {
    throw credentialError('EncodingAESKey 格式不正确，请填写如流平台提供的 Base64URLSafe 密钥（通常为 22 位）。');
  }
  return Object.freeze({
    appKey,
    appSecret,
    checkToken,
    encodingAESKey,
    agentId: normalizeAgentId(data.agentId),
    apiHost: normalizeApiHost(data.apiHost),
  });
}

export function maskRuliuAppKey(value) {
  const raw = clean(value);
  if (raw === '') return '如流机器人';
  if (raw.length <= 10) return `${raw.slice(0, 3)}•••`;
  return `${raw.slice(0, 6)}••••${raw.slice(-4)}`;
}
