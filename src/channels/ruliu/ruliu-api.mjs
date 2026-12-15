import { createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const RULIU_DEFAULT_API_HOST = 'https://api.im.baidu.com';
export const RULIU_TEXT_MAX_CHARS = 3000;

const TOKEN_REFRESH_MARGIN_MS = 300 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;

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

function pushMedia(list, url, { name, size, mediaType: type } = {}) {
  const normalized = mediaUrl(url);
  if (normalized === null) return;
  list.push({
    url: normalized,
    ...(name ? { name } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(type ? { mediaType: type } : {}),
  });
}

function extractPrivateImages(json) {
  const images = [];
  const type = String(json?.MsgType ?? json?.msgtype ?? '').toLowerCase();
  const picUrl = mediaField(json, ['PicUrl', 'picurl', 'PicURL', 'ImageUrl', 'imageUrl', 'imageurl', 'ImageURL'])
    ?? (type === 'image' || type === 'img'
      ? (isHttpUrl(json?.Content) ? json.Content : isHttpUrl(json?.content) ? json.content : undefined)
      : undefined);
  if (picUrl === undefined) return images;
  pushMedia(images, picUrl, {
    name: mediaName(mediaField(json, ['FileName', 'filename', 'fileName', 'Name', 'name'])),
    size: mediaSize(mediaField(json, ['FileSize', 'filesize', 'fileSize', 'Size', 'size'])),
    mediaType: mediaType(mediaField(json, ['ContentType', 'contentType', 'MimeType', 'mimetype'])),
  });
  return images;
}

function extractPrivateFiles(json) {
  const type = String(json?.MsgType ?? json?.msgtype ?? '').toLowerCase();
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
  const files = [];
  pushMedia(files, url, {
    name: mediaName(mediaField(json, nameKeys) ?? mediaField(nested, nameKeys)) ?? 'ruliu-file',
    size: mediaSize(mediaField(json, sizeKeys) ?? mediaField(nested, sizeKeys)),
    mediaType: mediaType(mediaField(json, typeKeys) ?? mediaField(nested, typeKeys)),
  });
  return files;
}

function extractGroupMedia(json) {
  const body = json?.message?.body;
  const images = [];
  const files = [];
  const textParts = [];
  if (Array.isArray(body)) {
    for (const item of body) {
      const type = String(item?.type ?? item?.Type ?? '').toUpperCase();
      if (type === 'TEXT' || type === 'MD') {
        textParts.push(String(item?.content ?? ''));
      } else if (type === 'FACE' || type === 'EMOJI' || type === 'EMOTION') {
        textParts.push('[表情]');
      } else if (type === 'IMAGE') {
        pushMedia(images, mediaField(item, ['downloadurl', 'downloadUrl', 'downloadURL', 'url'])
          ?? (isHttpUrl(item?.content) ? item.content : undefined), {
          name: mediaName(mediaField(item, ['filename', 'fileName', 'filename', 'name'])),
          size: mediaSize(mediaField(item, ['filesize', 'fileSize', 'size'])),
          mediaType: mediaType(mediaField(item, ['contenttype', 'contentType', 'mimetype', 'mimeType'])),
        });
      } else if (type === 'FILE') {
        pushMedia(files, mediaField(item, ['downloadurl', 'downloadUrl', 'downloadURL', 'fileurl',
          'fileUrl', 'url']) ?? (isHttpUrl(item?.content) ? item.content : undefined), {
          name: mediaName(mediaField(item, ['filename', 'fileName', 'name'])) ?? 'ruliu-file',
          size: mediaSize(mediaField(item, ['filesize', 'fileSize', 'size'])),
          mediaType: mediaType(mediaField(item, ['contenttype', 'contentType', 'mimetype', 'mimeType'])),
        });
      }
    }
  }
  let text = textParts.join('').trim();
  if (text === '') {
    const content = json?.message?.content ?? json?.content;
    if (typeof content === 'string') text = content.trim();
  }
  return { text, images, files };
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

  async sendText(chatId, text, { replyTo } = {}) {
    const content = String(text ?? '');
    if (content === '') return;
    const chunks = splitForIM(content);
    for (let index = 0; index < chunks.length; index += 1) {
      await this.#sendOne(chatId, chunks[index], index === 0 ? replyTo : undefined);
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

  async #sendOne(chatId, content, replyTo) {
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
        msgtype: this.#messageFormat === 'md' ? 'MD' : 'TEXT',
        clientmsgid: Date.now(),
        role: 'robot',
      };
      if (this.#agentId !== null) header.agentid = Number(this.#agentId);
      const message = {
        header,
        body: [{ type: this.#messageFormat === 'md' ? 'MD' : 'TEXT', content }],
      };
      if (replyTo !== undefined && replyTo !== null && replyTo !== '') {
        message.reply = { messageid: String(replyTo), replytype: '1' };
      }
      body = { message };
    } else {
      url = `${this.#apiHost}/api/v1/app/message/send`;
      const payload = { touser: target, msgtype: this.#messageFormat };
      payload[this.#messageFormat] = { content };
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
      if (text === '' && images.length === 0 && files.length === 0) {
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
      if (media.text === '' && media.images.length === 0 && media.files.length === 0) {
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
      if (media.text === '' && media.images.length === 0 && media.files.length === 0) {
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
    if (text === '' && images.length === 0 && files.length === 0) {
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
