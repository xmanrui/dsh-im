import { createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const RULIU_DEFAULT_API_HOST = 'https://api.im.baidu.com';
export const RULIU_TEXT_MAX_CHARS = 3000;

const TOKEN_REFRESH_MARGIN_MS = 300 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const FILE_DOWNLOAD_URL_PRIVATE_PATH = '/api/v1/open-file-service/file/get/download/url/robot-chat/byFid';
const FILE_DOWNLOAD_URL_GROUP_PATH = '/api/v1/open-file-service/file/get/download/url/byFid';
const BOS_GATEWAY = 'https://infoflow-open-gateway.baidu.com';
const BOS_UPLOAD_PATH = '/im/bos/upload';
const BOS_URL_PATH = '/im/bos/getUrl';
const BOS_LINK_TTL_SECONDS = 86_400;

function md5Hex(value) {
  return createHash('md5').update(String(value), 'utf8').digest('hex');
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function base64UrlDecode(value) {
  const normalized = String(value).replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function aesEcbDecrypt(cipherText, encodingAESKey) {
  const key = base64UrlDecode(encodingAESKey);
  const algorithm = key.length === 16 ? 'aes-128-ecb'
    : key.length === 24 ? 'aes-192-ecb'
      : key.length === 32 ? 'aes-256-ecb' : null;
  if (algorithm === null) {
    throw new Error(`encodingAESKey 解码后长度非法：${key.length} 字节（应为 16/24/32）`);
  }
  const decipher = createDecipheriv(algorithm, key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(base64UrlDecode(cipherText)), decipher.final()]).toString('utf8');
}

function extractPreciseId(rawJson, keys) {
  for (const key of keys) {
    const pattern = new RegExp(`"${key}"\\s*:\\s*"?([0-9]{15,})"?`, 'i');
    const match = pattern.exec(rawJson);
    if (match !== null) return match[1];
  }
  return undefined;
}

function textOfPrivate(json) {
  const type = String(json?.MsgType ?? json?.msgtype ?? '').toLowerCase();
  const content = json?.Content ?? json?.content;
  if (type === 'face' || type === 'emoji' || type === 'emotion') return '[表情]';
  if (type === '' || type === 'text' || type === 'md' || type === 'markdown' || type === 'richtext') {
    return typeof content === 'string' ? content.trim() : '';
  }
  return '';
}

function mediaField(object, keys) {
  if (!object || typeof object !== 'object') return undefined;
  for (const key of keys) {
    const value = object[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function mediaUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw === '') return null;
  return raw.startsWith('//') ? `https:${raw}` : raw;
}

function mediaSize(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : undefined;
}

function mediaType(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[\w.+-]+\/[\w.+-]+$/u.test(raw) ? raw : undefined;
}

function mediaName(value) {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().replace(/[\r\n]+/gu, ' ').slice(0, 255);
  return name === '' ? undefined : name;
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//iu.test(value.trim());
}

const FILE_ID_KEYS = ['fid', 'FID', 'Fid', 'fileId', 'fileID', 'FileId', 'FileID', 'fileid', 'file_id'];
const FILE_NAME_KEYS = ['fileName', 'filename', 'FileName', 'name', 'Name'];
const FILE_SIZE_KEYS = ['fileSize', 'filesize', 'FileSize', 'size', 'Size'];
const FILE_TYPE_KEYS = ['contentType', 'ContentType', 'contenttype', 'mimeType', 'MimeType', 'mimetype',
  'fileType', 'FileType', 'filetype'];
const FILE_URL_KEYS = ['url', 'URL', 'fileUrl', 'FileUrl', 'fileurl', 'downloadUrl', 'downloadurl',
  'DownloadUrl', 'downloadURL', 'FileDownloadUrl', 'filedownloadurl'];

function cleanFileId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id === '' ? undefined : id;
}

function parseJsonValue(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function pushMedia(list, url, { name, size, mediaType: type, requiresAuth = false } = {}) {
  const normalized = mediaUrl(url);
  if (normalized === null) return;
  list.push({
    url: normalized,
    ...(name ? { name } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(type ? { mediaType: type } : {}),
    ...(requiresAuth ? { requiresAuth: true } : {}),
  });
}

function pushFile(list, descriptor) {
  const url = descriptor?.url === undefined ? undefined : mediaUrl(descriptor.url);
  const fid = cleanFileId(descriptor?.fid);
  if (url === undefined && fid === undefined) return;
  const name = mediaName(descriptor?.name) ?? 'ruliu-file';
  const size = mediaSize(descriptor?.size);
  const type = mediaType(descriptor?.mediaType);
  if (url !== undefined && url !== null) {
    list.push({
      url,
      ...(fid ? { fid } : {}),
      ...(name ? { name } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(type ? { mediaType: type } : {}),
    });
    return;
  }
  list.push({
    fid,
    ...(name ? { name } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(type ? { mediaType: type } : {}),
  });
}

function collectFileDescriptors(roots) {
  const files = [];
  const seenFids = new Set();
  const seenUrls = new Set();
  const visited = new Set();

  const visit = (value, depth) => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const parsed = parseJsonValue(value);
      if (parsed !== undefined) visit(parsed, depth + 1);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);

    const fid = cleanFileId(mediaField(value, FILE_ID_KEYS));
    const objectType = String(mediaField(value, ['type', 'Type', 'msgType', 'MsgType']) ?? '').toLowerCase();
    const isFileType = objectType === 'file' || objectType === 'share_file';
    const url = isFileType ? mediaUrl(mediaField(value, FILE_URL_KEYS)) : null;
    if (fid !== undefined || url !== null) {
      const name = mediaName(mediaField(value, FILE_NAME_KEYS));
      const size = mediaSize(mediaField(value, FILE_SIZE_KEYS));
      const type = mediaType(mediaField(value, FILE_TYPE_KEYS));
      const key = fid ?? url;
      const seen = fid ? seenFids : seenUrls;
      if (key && !seen.has(key)) {
        seen.add(key);
        pushFile(files, {
          ...(fid ? { fid } : {}),
          ...(url !== null ? { url } : {}),
          ...(name ? { name } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(type ? { mediaType: type } : {}),
        });
      }
    }

    for (const child of Object.values(value)) visit(child, depth + 1);
  };

  for (const root of roots) visit(root, 0);
  return files;
}

/**
 * Extract file descriptors from a Ruliu `getSingleMsg` content payload. The
 * platform has used both flat `{ fid, fileName, ... }` file messages and
 * `content.blocks` arrays, so this walks the content recursively.
 */
export function extractFilesFromContent(content) {
  if (typeof content === 'string' && isHttpUrl(content)) {
    return [{ url: mediaUrl(content) }];
  }
  return collectFileDescriptors([content]);
}

function extractPrivateImages(json) {
  const images = [];
  const type = String(json?.MsgType ?? json?.msgtype ?? '').toLowerCase();
  const newUrl = mediaField(json, ['ImgDownloadurl', 'imgDownloadurl', 'imgDownloadUrl', 'ImgDownloadUrl']);
  const picUrl = mediaField(json, ['PicUrl', 'picurl', 'PicURL', 'ImageUrl', 'imageUrl', 'imageurl', 'ImageURL'])
    ?? (type === 'image' || type === 'img'
      ? (isHttpUrl(json?.Content) ? json.Content : isHttpUrl(json?.content) ? json.content : undefined)
      : undefined);
  const url = newUrl ?? picUrl;
  if (url === undefined) return images;
  pushMedia(images, url, {
    name: mediaName(mediaField(json, ['FileName', 'filename', 'fileName', 'Name', 'name'])),
    size: mediaSize(mediaField(json, ['FileSize', 'filesize', 'fileSize', 'Size', 'size'])),
    mediaType: mediaType(mediaField(json, ['ContentType', 'contentType', 'MimeType', 'mimetype'])),
    requiresAuth: newUrl !== undefined,
  });
  return images;
}

function extractPrivateFiles(json) {
  const type = String(json?.MsgType ?? json?.msgtype ?? '').toLowerCase();
  const files = collectFileDescriptors([json]);
  if (files.length > 0) return files;
  const nested = json?.File && typeof json.File === 'object' ? json.File
    : json?.file && typeof json.file === 'object' ? json.file : null;
  const urlKeys = ['FileUrl', 'fileUrl', 'fileurl', 'DownloadUrl', 'downloadUrl', 'downloadurl',
    'FileDownloadUrl', 'filedownloadurl'];
  const dedicatedUrl = mediaField(json, urlKeys) ?? mediaField(nested, urlKeys);
  if (!/file/u.test(type) && dedicatedUrl === undefined) return [];
  let url = dedicatedUrl;
  if (url === undefined && /file/u.test(type)) {
    url = [json?.Content, json?.content, nested?.Content, nested?.content].find(isHttpUrl);
  }
  if (url === undefined) return [];
  const nameKeys = ['FileName', 'filename', 'fileName', 'Name', 'name', 'FileId', 'fileid', 'fileID'];
  const sizeKeys = ['FileSize', 'filesize', 'fileSize', 'Size', 'size'];
  const typeKeys = ['ContentType', 'contentType', 'MimeType', 'mimetype'];
  const legacyFiles = [];
  pushFile(legacyFiles, {
    url,
    name: mediaName(mediaField(json, nameKeys) ?? mediaField(nested, nameKeys)) ?? 'ruliu-file',
    size: mediaSize(mediaField(json, sizeKeys) ?? mediaField(nested, sizeKeys)),
    mediaType: mediaType(mediaField(json, typeKeys) ?? mediaField(nested, typeKeys)),
  });
  return legacyFiles;
}

function extractGroupMedia(json) {
  const body = json?.message?.body;
  const images = [];
  const textParts = [];
  if (Array.isArray(body)) {
    for (const item of body) {
      const type = String(item?.type ?? item?.Type ?? '').toUpperCase();
      if (type === 'TEXT' || type === 'MD') {
        textParts.push(String(item?.content ?? ''));
      } else if (type === 'FACE' || type === 'EMOJI' || type === 'EMOTION') {
        textParts.push('[表情]');
      } else if (type === 'IMAGE') {
        const newUrl = mediaField(item, ['imgDownloadurl', 'imgDownloadUrl', 'ImgDownloadurl']);
        const url = newUrl ?? mediaField(item, ['downloadurl', 'downloadUrl', 'downloadURL', 'url'])
          ?? (isHttpUrl(item?.content) ? item.content : undefined);
        pushMedia(images, url, {
          name: mediaName(mediaField(item, ['filename', 'fileName', 'filename', 'name'])),
          size: mediaSize(mediaField(item, ['filesize', 'fileSize', 'size'])),
          mediaType: mediaType(mediaField(item, ['contenttype', 'contentType', 'mimetype', 'mimeType'])),
          requiresAuth: newUrl !== undefined,
        });
      }
    }
  }
  let text = textParts.join('').trim();
  if (text === '') {
    const content = json?.message?.content ?? json?.content;
    if (typeof content === 'string') text = content.trim();
  }
  const files = collectFileDescriptors([json]);
  return { text, images, files };
}

function groupMessageHasFile(json) {
  const headerType = String(json?.message?.header?.msgtype ?? json?.message?.header?.MsgType ?? '').toLowerCase();
  if (/file/u.test(headerType)) return true;
  const body = json?.message?.body;
  return Array.isArray(body) && body.some((item) => (
    String(item?.type ?? item?.Type ?? '').toUpperCase() === 'FILE'
  ));
}

function buildBosObjectKey(fileName) {
  const extension = /\.[A-Za-z0-9]{1,8}$/u.exec(fileName)?.[0]?.toLowerCase() ?? '';
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `sdk-uploads/${date}/${randomUUID()}${extension}`;
}

function safeUploadFileName(value) {
  const cleaned = String(value ?? '')
    .replace(/[\\/]/gu, '_')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 255);
  return cleaned === '' ? 'ruliu-file' : cleaned;
}

function splitForIM(text, limit = RULIU_TEXT_MAX_CHARS) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (line.length > limit) {
      if (current !== '') { chunks.push(current); current = ''; }
      for (let index = 0; index < line.length; index += limit) chunks.push(line.slice(index, index + limit));
      continue;
    }
    if (current !== '' && current.length + 1 + line.length > limit) {
      chunks.push(current);
      current = line;
    } else {
      current = current === '' ? line : `${current}\n${line}`;
    }
  }
  if (current !== '') chunks.push(current);
  return chunks.length === 0 ? [text] : chunks;
}

function readSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  return timeout;
}

function websocketCallbackToken(value) {
  const raw = clean(value);
  if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9]{3,32}$/u.test(raw)) return raw;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(20);
  let token = '';
  for (let index = 0; index < 20; index += 1) token += alphabet[bytes[index] % alphabet.length];
  return token;
}

function responseOk(response, parsed, raw) {
  if (!response.ok) return false;
  if (parsed === undefined) return raw.trim() === '';
  const okCode = (value) => value === 'ok' || value === 0 || value === '0'
    || value === 200 || value === '200';
  if (parsed.code !== undefined && !okCode(parsed.code)) return false;
  if (parsed.errcode !== undefined && String(parsed.errcode) !== '0') return false;
  const inner = parsed.data?.errcode ?? parsed.data?.errCode;
  if (inner !== undefined && inner !== null && String(inner) !== '0') return false;
  return true;
}

/**
 * Minimal Ruliu (InfoFlow) protocol client. Depends only on node:crypto and
 * fetch; the supported surface is text/markdown chat plus callback registration.
 */
export class RuliuApi {
  #appKey;
  #appSecret;
  #agentId;
  #apiHost;
  #checkToken;
  #encodingAESKey;
  #messageFormat;
  #fetchImpl;
  #timeoutMs;
  #logger;
  #signal;
  #token = null;
  #tokenExpiresAt = 0;
  #tokenPromise = null;

  constructor({
    appKey,
    appSecret,
    agentId = null,
    apiHost = RULIU_DEFAULT_API_HOST,
    checkToken = '',
    encodingAESKey = '',
    messageFormat = 'text',
    fetchImpl = globalThis.fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
    logger = console,
    signal,
  } = {}) {
    if (typeof appKey !== 'string' || appKey.trim() === ''
      || typeof appSecret !== 'string' || appSecret.trim() === '') {
      throw new TypeError('RuliuApi requires appKey and appSecret');
    }
    if (typeof fetchImpl !== 'function') throw new TypeError('RuliuApi requires fetch');
    this.#appKey = appKey.trim();
    this.#appSecret = appSecret.trim();
    this.#agentId = agentId === undefined || agentId === null || agentId === '' ? null : String(agentId);
    this.#apiHost = String(apiHost || RULIU_DEFAULT_API_HOST).replace(/\/+$/u, '');
    this.#checkToken = clean(checkToken);
    this.#encodingAESKey = clean(encodingAESKey);
    this.#messageFormat = String(messageFormat ?? 'text').toLowerCase() === 'md' ? 'md' : 'text';
    this.#fetchImpl = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#logger = logger;
    this.#signal = signal;
  }

  get encodingConfigured() {
    return this.#encodingAESKey !== '';
  }

  async getAccessToken({ force = false } = {}) {
    if (!force && this.#token !== null && Date.now() < this.#tokenExpiresAt) return this.#token;
    if (this.#tokenPromise) return this.#tokenPromise;
    this.#tokenPromise = (async () => {
      let response;
      try {
        response = await this.#fetchImpl(`${this.#apiHost}/api/v1/auth/app_access_token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ app_key: this.#appKey, app_secret: md5Hex(this.#appSecret) }),
          signal: readSignal(this.#signal, this.#timeoutMs),
        });
      } catch (error) {
        const wrapped = new Error('无法连接如流开放平台，请检查网络或 API 地址。', { cause: error });
        wrapped.code = 'ruliu-network-error';
        throw wrapped;
      }
      const raw = await response.text().catch(() => '');
      let payload = null;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      const token = payload?.data?.app_access_token;
      const codeOk = payload?.code === undefined
        || payload.code === 'ok' || payload.code === 0 || payload.code === '0'
        || payload.code === 200 || payload.code === '200';
      const errOk = payload?.errcode === undefined || String(payload.errcode) === '0';
      if (!response.ok || payload === null || typeof token !== 'string' || token === ''
        || !codeOk || !errOk) {
        const error = new Error('如流应用凭证校验失败，请检查 AppKey 和 AppSecret。');
        error.code = 'ruliu-invalid-credentials';
        error.cause = new Error(`HTTP ${response.status} ${raw.slice(0, 200)}`);
        throw error;
      }
      const expiresInSec = Number(payload?.data?.expire ?? payload?.data?.expires_in ?? 7200);
      this.#token = token;
      this.#tokenExpiresAt = Date.now() + Math.max(60, expiresInSec * 1000 - TOKEN_REFRESH_MARGIN_MS);
      return token;
    })();
    try {
      return await this.#tokenPromise;
    } catch (error) {
      this.#token = null;
      this.#tokenExpiresAt = 0;
      throw error;
    } finally {
      this.#tokenPromise = null;
    }
  }

  async registerCallback({ callbackUrl, checkToken = this.#checkToken, encodingAESKey = this.#encodingAESKey } = {}) {
    if (clean(callbackUrl) === '') return { ok: false, code: 'no-url', message: '没有可用的回调地址' };
    const accessToken = await this.getAccessToken();
    let response;
    try {
      response = await this.#fetchImpl(`${this.#apiHost}/api/v1/imRobot/updateReCallUrl`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer-${accessToken}`,
        },
        body: JSON.stringify({
          recallUrl: callbackUrl,
          receiveMsgState: 1,
          token: checkToken,
          encodingAesKey: encodingAESKey,
          enWebSocket: 0,
        }),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('无法连接如流开放平台，请检查网络或 API 地址。', { cause: error });
      wrapped.code = 'ruliu-network-error';
      throw wrapped;
    }
    const raw = await response.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    const code = parsed?.code ?? parsed?.data?.code ?? response.status;
    const ok = responseOk(response, parsed, raw);
    const result = {
      ok,
      code: String(code),
      message: ok ? `已注册回调 ${callbackUrl}` : String(parsed?.msg ?? parsed?.message ?? raw.slice(0, 200)),
    };
    if (!ok) this.#logger?.warn?.('[dsh-im:ruliu] callback registration failed:', result.code, result.message);
    return result;
  }

  /**
   * Switch the bot to Ruliu's WebSocket (long-connection) callback mode. The
   * official SDK calls the same endpoint after the WebSocket has connected.
   */
  async enableWebSocket({ token = this.#checkToken } = {}) {
    const callbackToken = websocketCallbackToken(token);
    const accessToken = await this.getAccessToken();
    let response;
    try {
      response = await this.#fetchImpl(`${this.#apiHost}/api/v1/imRobot/updateReCallUrl`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer-${accessToken}`,
        },
        body: JSON.stringify({
          enWebSocket: 1,
          receiveMsgState: 1,
          token: callbackToken,
        }),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('无法连接如流开放平台，请检查网络或 API 地址。', { cause: error });
      wrapped.code = 'ruliu-network-error';
      throw wrapped;
    }
    const raw = await response.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    const code = parsed?.code ?? parsed?.data?.code ?? response.status;
    const ok = responseOk(response, parsed, raw);
    const result = {
      ok,
      code: String(code),
      message: ok ? '已切换为长连接回调' : String(parsed?.msg ?? parsed?.message ?? raw.slice(0, 200)),
    };
    if (!ok) this.#logger?.warn?.('[dsh-im:ruliu] long-connection registration failed:', result.code, result.message);
    return result;
  }

  /**
   * Fetch the rich content of one message (used to recover native face/emoji
   * names that the real-time payload collapses to "[表情]").
   */
  async getMessageDetail({ fromId, receiverId, receiverType, msgId } = {}) {
    if (!fromId || receiverId === undefined || receiverId === null || String(receiverId) === ''
      || !msgId || (receiverType !== 2 && receiverType !== 7)) return null;
    const accessToken = await this.getAccessToken();
    const params = new URLSearchParams({
      fromId: String(fromId),
      receiverId: String(receiverId),
      receiverType: String(receiverType),
      msgId: String(msgId),
    });
    let response;
    try {
      response = await this.#fetchImpl(
        `${this.#apiHost}/api/v1/im/message/getSingleMsg?${params.toString()}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer-${accessToken}` },
          signal: readSignal(this.#signal, this.#timeoutMs),
        },
      );
    } catch (error) {
      this.#logger?.warn?.('[dsh-im:ruliu] message detail request failed:', error?.message ?? error);
      return null;
    }
    const raw = await response.text().catch(() => '');
    let payload;
    try { payload = JSON.parse(raw); } catch {
      this.#logger?.warn?.('[dsh-im:ruliu] message detail returned invalid JSON');
      return null;
    }
    const outerCode = payload?.code;
    const innerCode = payload?.data?.code;
    const ok = response.ok
      && (outerCode === undefined || outerCode === 'ok' || outerCode === 0
        || outerCode === '0' || outerCode === 200 || outerCode === '200')
      && (innerCode === undefined || innerCode === 200 || innerCode === '200'
        || innerCode === 0 || innerCode === '0' || innerCode === 'ok');
    if (!ok) {
      this.#logger?.warn?.('[dsh-im:ruliu] message detail request failed:', response.status, String(outerCode ?? ''));
      return null;
    }
    const items = payload?.data?.data?.items ?? payload?.data?.items ?? [];
    return Array.isArray(items) ? (items[0] ?? null) : null;
  }

  /**
   * Resolve a chat file's `fid` into a short-lived download URL. The bytes
   * themselves still need the app access token in `x-openapi-gateway-identity`.
   */
  async getFileDownloadUrl({ fid, chatType, chatId, fileMsgId } = {}) {
    const normalizedFid = cleanFileId(fid);
    if (normalizedFid === undefined) {
      const error = new Error('如流文件消息缺少 fid。');
      error.code = 'ruliu-file-invalid';
      throw error;
    }
    const group = chatType === 'group' || chatType === 2 || chatType === '2';
    const groupChatId = group ? String(chatId ?? '') : '';
    const groupMessageId = group ? String(fileMsgId ?? '') : '';
    if (group && (groupChatId === '' || groupMessageId === '')) {
      const error = new Error('如流群文件缺少群标识或消息 ID。');
      error.code = 'ruliu-file-invalid';
      throw error;
    }
    const accessToken = await this.getAccessToken();
    const path = group ? FILE_DOWNLOAD_URL_GROUP_PATH : FILE_DOWNLOAD_URL_PRIVATE_PATH;
    const body = group
      ? { fid: normalizedFid, chatType: 2, chatId: groupChatId, fileMsgId: groupMessageId }
      : { fid: normalizedFid, chatType: 1 };
    let response;
    try {
      response = await this.#fetchImpl(`${this.#apiHost}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer-${accessToken}`,
        },
        body: JSON.stringify(body),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('无法连接如流文件服务。', { cause: error });
      wrapped.code = 'ruliu-network-error';
      throw wrapped;
    }
    const raw = await response.text().catch(() => '');
    let payload;
    try { payload = JSON.parse(raw); } catch { payload = undefined; }
    if (!responseOk(response, payload, raw)) {
      const detail = String(payload?.msg ?? payload?.message ?? raw.slice(0, 200))
        .replace(/[\r\n]+/gu, ' ').trim();
      const error = new Error(`获取如流文件下载地址失败${detail ? `：${detail}` : '。'}`);
      error.code = /(?:未授权|无权限|permission|forbidden)/iu.test(detail)
        ? 'ruliu-file-permission-required'
        : 'ruliu-file-download-url-failed';
      throw error;
    }
    const top = payload?.data ?? payload;
    const innerCode = top?.code;
    const innerOk = innerCode === undefined || innerCode === null
      || innerCode === 0 || innerCode === '0' || innerCode === 200 || innerCode === '200';
    const data = top?.data ?? top;
    const url = mediaUrl(data?.url);
    if (!innerOk || url === null) {
      const detail = String(top?.msg ?? top?.message ?? payload?.msg ?? payload?.message ?? '')
        .replace(/[\r\n]+/gu, ' ').trim();
      const error = new Error(`获取如流文件下载地址失败${detail ? `：${detail}` : '。'}`);
      error.code = /(?:未授权|无权限|permission|forbidden)/iu.test(detail)
        ? 'ruliu-file-permission-required'
        : 'ruliu-file-download-url-failed';
      throw error;
    }
    const fileName = typeof data?.fileName === 'string' && data.fileName.trim() !== ''
      ? data.fileName.trim() : undefined;
    const fileSize = Number(data?.fileSize);
    return {
      url,
      ...(fileName ? { fileName } : {}),
      ...(Number.isFinite(fileSize) ? { fileSize } : {}),
    };
  }

  /**
   * Upload an outbound file to Ruliu's BOS gateway and return a temporary
   * download URL. Ruliu's bot API has no native file-message type, so callers
   * deliver this URL in a message (the SDK exposes the same upload route).
   */
  async uploadFile({ bytes, fileName, expirationSeconds = BOS_LINK_TTL_SECONDS } = {}) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? new Uint8Array());
    if (buffer.length === 0) {
      const error = new Error('如流文件内容为空。');
      error.code = 'artifact-empty';
      throw error;
    }
    if (typeof FormData !== 'function' || typeof Blob !== 'function') {
      const error = new Error('当前运行环境不支持上传如流文件。');
      error.code = 'ruliu-file-upload-failed';
      throw error;
    }
    const safeName = safeUploadFileName(fileName);
    const objectKey = buildBosObjectKey(safeName);
    const ttl = Math.min(86_400, Math.max(1, Number.isFinite(Number(expirationSeconds))
      ? Math.trunc(Number(expirationSeconds)) : BOS_LINK_TTL_SECONDS));
    const accessToken = await this.getAccessToken();
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: 'application/octet-stream' }), safeName);
    form.append('objectKey', objectKey);
    const postHeaders = () => ({
      authorization: `Bearer-${accessToken}`,
      logid: randomUUID(),
      'x-op-access-channel': 'node_sdk',
    });
    let uploadResponse;
    try {
      uploadResponse = await this.#fetchImpl(`${BOS_GATEWAY}${BOS_UPLOAD_PATH}`, {
        method: 'POST',
        headers: postHeaders(),
        body: form,
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('上传如流文件失败。', { cause: error });
      wrapped.code = 'ruliu-file-upload-failed';
      throw wrapped;
    }
    const uploadRaw = await uploadResponse.text().catch(() => '');
    let uploadPayload;
    try { uploadPayload = JSON.parse(uploadRaw); } catch { uploadPayload = undefined; }
    const uploadCode = uploadPayload?.code;
    const uploadOk = uploadResponse.ok && uploadPayload !== undefined
      && (uploadCode === 200 || uploadCode === '200' || uploadCode === 0 || uploadCode === '0' || uploadCode === 'ok');
    const uploadedKey = cleanFileId(uploadPayload?.data?.object_key ?? uploadPayload?.data?.objectKey);
    if (!uploadOk || uploadedKey === undefined) {
      const error = new Error('上传如流文件失败。');
      error.code = 'ruliu-file-upload-failed';
      throw error;
    }
    const query = new URLSearchParams({
      objectKey: uploadedKey,
      expirationSeconds: String(ttl),
      responseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    });
    let urlResponse;
    try {
      urlResponse = await this.#fetchImpl(`${BOS_GATEWAY}${BOS_URL_PATH}?${query.toString()}`, {
        method: 'GET',
        headers: postHeaders(),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('获取如流文件链接失败。', { cause: error });
      wrapped.code = 'ruliu-file-url-failed';
      throw wrapped;
    }
    const urlRaw = await urlResponse.text().catch(() => '');
    let urlPayload;
    try { urlPayload = JSON.parse(urlRaw); } catch { urlPayload = undefined; }
    const urlCode = urlPayload?.code;
    const urlOk = urlResponse.ok && urlPayload !== undefined
      && (urlCode === 200 || urlCode === '200' || urlCode === 0 || urlCode === '0' || urlCode === 'ok');
    const url = mediaUrl(urlPayload?.data?.url);
    if (!urlOk || url === null) {
      const error = new Error('获取如流文件链接失败。');
      error.code = 'ruliu-file-url-failed';
      throw error;
    }
    const effectiveTtl = Number(urlPayload?.data?.expiration_seconds);
    return {
      url,
      objectKey: uploadedKey,
      fileName: safeName,
      expirationSeconds: Number.isFinite(effectiveTtl) && effectiveTtl > 0 ? effectiveTtl : ttl,
    };
  }

  async sendText(chatId, text, { replyTo, format } = {}) {
    const content = String(text ?? '');
    if (content === '') return;
    const chunks = splitForIM(content);
    for (let index = 0; index < chunks.length; index += 1) {
      await this.#sendOne(chatId, chunks[index], index === 0 ? replyTo : undefined, format);
    }
  }

  async sendImage(chatId, base64) {
    const content = String(base64 ?? '');
    if (content === '') {
      const error = new Error('发送如流图片失败：图片内容为空。');
      error.code = 'ruliu-send-failed';
      throw error;
    }
    const [kind, target] = String(chatId).split(':', 2);
    const accessToken = await this.getAccessToken();
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer-${accessToken}`,
    };
    let url;
    let body;
    if (kind === 'group') {
      url = `${this.#apiHost}/api/v1/robot/msg/groupmsgsend`;
      const numericTarget = /^\d+$/u.test(target ?? '') ? Number(target) : target;
      const header = {
        toid: numericTarget,
        totype: 'GROUP',
        msgtype: 'IMAGE',
        clientmsgid: Date.now(),
        role: 'robot',
      };
      if (this.#agentId !== null) header.agentid = Number(this.#agentId);
      body = { message: { header, body: [{ type: 'IMAGE', content }] } };
    } else {
      url = `${this.#apiHost}/api/v1/app/message/send`;
      body = { touser: target, msgtype: 'image', image: { content } };
      if (this.#agentId !== null) body.agentid = Number(this.#agentId);
    }
    let response;
    try {
      response = await this.#fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('发送如流图片失败：无法连接如流开放平台。', { cause: error });
      wrapped.code = 'ruliu-network-error';
      throw wrapped;
    }
    const raw = await response.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (!responseOk(response, parsed, raw)) {
      const detail = String(parsed?.msg ?? parsed?.message ?? raw.slice(0, 200)).replace(/[\r\n]+/gu, ' ');
      const error = new Error(`发送如流图片失败：${detail || `HTTP ${response.status}`}`);
      error.code = 'ruliu-send-failed';
      throw error;
    }
    this.#logger?.debug?.('[dsh-im:ruliu] image sent', chatId, content.length);
  }

  async #sendOne(chatId, content, replyTo, format = this.#messageFormat) {
    const normalizedFormat = String(format ?? '').toLowerCase() === 'md' ? 'md' : 'text';
    const [kind, target] = String(chatId).split(':', 2);
    const accessToken = await this.getAccessToken();
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer-${accessToken}`,
    };
    let url;
    let body;
    if (kind === 'group') {
      url = `${this.#apiHost}/api/v1/robot/msg/groupmsgsend`;
      const numericTarget = /^\d+$/u.test(target ?? '') ? Number(target) : target;
      const header = {
        toid: numericTarget,
        totype: 'GROUP',
        msgtype: normalizedFormat === 'md' ? 'MD' : 'TEXT',
        clientmsgid: Date.now(),
        role: 'robot',
      };
      if (this.#agentId !== null) header.agentid = Number(this.#agentId);
      const message = {
        header,
        body: [{ type: normalizedFormat === 'md' ? 'MD' : 'TEXT', content }],
      };
      if (replyTo !== undefined && replyTo !== null && replyTo !== '') {
        message.reply = { messageid: String(replyTo), replytype: '1' };
      }
      body = { message };
    } else {
      url = `${this.#apiHost}/api/v1/app/message/send`;
      const payload = { touser: target, msgtype: normalizedFormat };
      payload[normalizedFormat] = { content };
      if (this.#agentId !== null) payload.agentid = Number(this.#agentId);
      body = payload;
    }
    let response;
    try {
      response = await this.#fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: readSignal(this.#signal, this.#timeoutMs),
      });
    } catch (error) {
      const wrapped = new Error('发送如流消息失败：无法连接如流开放平台。', { cause: error });
      wrapped.code = 'ruliu-network-error';
      throw wrapped;
    }
    const raw = await response.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (!responseOk(response, parsed, raw)) {
      const detail = String(parsed?.msg ?? parsed?.message ?? raw.slice(0, 200)).replace(/[\r\n]+/gu, ' ');
      const error = new Error(`发送如流消息失败：${detail || `HTTP ${response.status}`}`);
      error.code = 'ruliu-send-failed';
      throw error;
    }
    this.#logger?.debug?.('[dsh-im:ruliu] sent', chatId, content.length);
  }

  /**
   * Parse one webhook request. Returns either a literal reply to send back,
   * an ignored event, or a normalized message for the bridge.
   */
  parseInbound(request, raw) {
    const contentType = String(request?.headers?.['content-type'] ?? '').toLowerCase();
    const body = String(raw ?? '');
    const queryParams = (() => {
      try {
        return new URL(request?.url ?? '/', 'http://localhost').searchParams;
      } catch {
        return new URLSearchParams();
      }
    })();

    const reply = (status, bodyText, responseContentType = 'text/plain; charset=utf-8') => ({
      kind: 'reply', status, contentType: responseContentType, body: bodyText,
    });

    const verifyChallenge = (params) => {
      if (!params.has('echostr')) return null;
      const echostr = params.get('echostr') ?? '';
      const signature = params.get('signature') ?? '';
      const timestamp = params.get('timestamp') ?? '';
      const rn = params.get('rn') ?? '';
      if (this.#checkToken === '') return reply(500, 'checkToken 未配置');
      const expected = md5Hex(`${rn}${timestamp}${this.#checkToken}`);
      if (!safeEqual(expected, signature)) {
        this.#logger?.warn?.('[dsh-im:ruliu] callback signature mismatch');
        return reply(403, 'Invalid signature');
      }
      return reply(200, echostr);
    };
    const queryChallenge = verifyChallenge(queryParams);
    if (queryChallenge !== null) return queryChallenge;

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(body);
      const formChallenge = verifyChallenge(form);
      if (formChallenge !== null) return formChallenge;
      const messageJson = form.get('messageJson');
      if (messageJson === null) return reply(400, 'unsupported content type');
      let cipher;
      try {
        cipher = JSON.parse(messageJson)?.Encrypt;
      } catch {
        return reply(400, 'failed to parse message');
      }
      if (typeof cipher !== 'string' || cipher === '') return reply(400, 'missing Encrypt');
      const plain = this.#decodePlain(cipher);
      if (plain === null) return reply(500, 'decryption failed');
      const messageId = extractPreciseId(plain.raw, ['MsgId', 'msgid', 'messageid', 'MessageId']);
      const senderId = plain.json.FromUserId ?? plain.json.fromuserid ?? plain.json.fromUserId
        ?? plain.json.senderid ?? plain.json.SenderId;
      const text = textOfPrivate(plain.json);
      const images = extractPrivateImages(plain.json);
      const files = extractPrivateFiles(plain.json);
      const msgType = String(plain.json.MsgType ?? plain.json.msgtype ?? '');
      const needsFileDetail = files.length === 0 && /file/u.test(msgType);
      if (text === '' && images.length === 0 && files.length === 0 && !needsFileDetail) {
        return { kind: 'ignore', reason: `非文本消息（MsgType=${String(plain.json.MsgType ?? '')}）` };
      }
      if (senderId === undefined || senderId === null || String(senderId) === '') {
        return { kind: 'ignore', reason: '单聊消息缺少发送者' };
      }
      const targetId = String(senderId);
      return {
        kind: 'message',
        chatType: 'private',
        chatId: `private:${targetId}`,
        targetId,
        text,
        messageId: messageId ?? undefined,
        senderId: targetId,
        images,
        files,
        ...(needsFileDetail ? { needsFileDetail: true } : {}),
      };
    }

    if (contentType.includes('text/plain')) {
      const plain = this.#decodePlain(body.trim());
      if (plain === null) return reply(500, 'decryption failed');
      const json = plain.json;
      const header = json?.message?.header ?? {};
      const messageId = extractPreciseId(plain.raw, ['messageid', 'msgid', 'MsgId', 'MessageId'])
        ?? (header.messageid === undefined ? undefined : String(header.messageid));
      const groupId = extractPreciseId(plain.raw, ['groupid'])
        ?? json?.groupid ?? header.toid ?? json?.toid;
      const senderId = header.fromuserid ?? header.fromUserId ?? json?.fromid ?? json?.FromUserId;
      const media = extractGroupMedia(json);
      const needsFileDetail = media.files.length === 0 && groupMessageHasFile(json);
      if (media.text === '' && media.images.length === 0 && media.files.length === 0 && !needsFileDetail) {
        return { kind: 'ignore', reason: `非文本群消息（msgtype=${String(header.msgtype ?? '')}）` };
      }
      if (groupId === undefined || groupId === null || String(groupId) === '') {
        return { kind: 'ignore', reason: '群消息缺少群标识' };
      }
      if (senderId === undefined || senderId === null || String(senderId) === '') {
        return { kind: 'ignore', reason: '群消息缺少发送者' };
      }
      const targetId = String(groupId);
      return {
        kind: 'message',
        chatType: 'group',
        chatId: `group:${targetId}`,
        targetId,
        text: media.text,
        messageId: messageId ?? undefined,
        senderId: String(senderId),
        images: media.images,
        files: media.files,
        ...(needsFileDetail ? { needsFileDetail: true } : {}),
      };
    }

    return reply(400, 'unsupported content type');
  }

  /**
   * Normalize a plaintext payload delivered over Ruliu's WebSocket long
   * connection. The payload has the same message fields as the decrypted
   * webhook payload.
   */
  parsePlainPayload(payload, { chatType } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { kind: 'ignore', reason: 'empty payload' };
    }
    const group = chatType === 'group' || Boolean(payload.groupid ?? payload.groupId)
      || Boolean(payload.message?.header);
    const header = payload?.message?.header ?? {};
    if (group) {
      const senderId = header.fromuserid ?? header.fromUserId ?? payload.fromid ?? payload.FromUserId;
      const groupId = payload.groupid ?? payload.groupId ?? header.toid ?? payload.toid;
      const messageId = header.messageid ?? header.msgid ?? payload.MsgId ?? payload.messageid;
      if (groupId === undefined || groupId === null || String(groupId) === '') {
        return { kind: 'ignore', reason: '群消息缺少群标识' };
      }
      if (senderId === undefined || senderId === null || String(senderId) === '') {
        return { kind: 'ignore', reason: '群消息缺少发送者' };
      }
      const media = extractGroupMedia(payload);
      const needsFileDetail = media.files.length === 0 && groupMessageHasFile(payload);
      if (media.text === '' && media.images.length === 0 && media.files.length === 0 && !needsFileDetail) {
        return { kind: 'ignore', reason: `非文本群消息（msgtype=${String(header.msgtype ?? '')}）` };
      }
      const targetId = String(groupId);
      return {
        kind: 'message',
        chatType: 'group',
        chatId: `group:${targetId}`,
        targetId,
        text: media.text,
        messageId: messageId === undefined || messageId === null ? undefined : String(messageId),
        senderId: String(senderId),
        images: media.images,
        files: media.files,
        ...(needsFileDetail ? { needsFileDetail: true } : {}),
      };
    }
    const senderId = payload.FromUserId ?? payload.fromuserid ?? payload.fromUserId
      ?? payload.senderid ?? payload.SenderId;
    if (senderId === undefined || senderId === null || String(senderId) === '') {
      return { kind: 'ignore', reason: '单聊消息缺少发送者' };
    }
    const text = textOfPrivate(payload);
    const images = extractPrivateImages(payload);
    const files = extractPrivateFiles(payload);
    const msgType = String(payload.MsgType ?? payload.msgtype ?? '');
    const needsFileDetail = files.length === 0 && /file/u.test(msgType);
    if (text === '' && images.length === 0 && files.length === 0 && !needsFileDetail) {
      return { kind: 'ignore', reason: `非文本消息（MsgType=${String(payload.MsgType ?? '')}）` };
    }
    const targetId = String(senderId);
    const messageId = payload.MsgId ?? payload.msgid ?? payload.messageid ?? payload.MessageId;
    return {
      kind: 'message',
      chatType: 'private',
      chatId: `private:${targetId}`,
      targetId,
      text,
      messageId: messageId === undefined || messageId === null ? undefined : String(messageId),
      senderId: targetId,
      images,
      files,
      ...(needsFileDetail ? { needsFileDetail: true } : {}),
    };
  }

  #decodePlain(cipher) {
    let text;
    try {
      text = this.#encodingAESKey === '' ? cipher : aesEcbDecrypt(cipher, this.#encodingAESKey);
    } catch (error) {
      this.#logger?.warn?.('[dsh-im:ruliu] decrypt failed:', String(error?.message ?? error));
      return null;
    }
    try {
      return { json: JSON.parse(text), raw: text };
    } catch {
      this.#logger?.warn?.('[dsh-im:ruliu] plaintext is not JSON:', text.slice(0, 120));
      return null;
    }
  }
}

export function createRuliuApi(options) {
  return new RuliuApi(options);
}
