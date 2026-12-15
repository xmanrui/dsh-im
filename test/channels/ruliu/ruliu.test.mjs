import assert from 'node:assert/strict';
import test from 'node:test';
import { createCipheriv, createHash } from 'node:crypto';

import {
  RuliuApi,
  aesEcbDecrypt,
} from '../../../src/channels/ruliu/ruliu-api.mjs';
import {
  parseRuliuCredential,
  validEncodingAesKey,
} from '../../../src/channels/ruliu/credentials.mjs';
import { RuliuCallbackServer } from '../../../src/channels/ruliu/callback-server.mjs';
import { resolveRuliuCallbackUrl } from '../../../src/channels/ruliu/callback-url.mjs';
import { prepareRuliuImageBase64 } from '../../../src/channels/ruliu/media.mjs';
import { replaceFacePlaceholders } from '../../../src/channels/ruliu/emoji.mjs';

const AES_KEY = Buffer.from('0123456789abcdef').toString('base64url');
const CHECK_TOKEN = 'UnitTestCheckToken123';

function encrypt(text) {
  const key = Buffer.from(AES_KEY, 'base64url');
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64url');
}

function md5(value) {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

function makeApi(overrides = {}) {
  return new RuliuApi({
    appKey: 'app-key',
    appSecret: 'app-secret',
    checkToken: CHECK_TOKEN,
    encodingAESKey: AES_KEY,
    ...overrides,
  });
}

test('credentials validate Ruliu application and callback values', () => {
  assert.equal(validEncodingAesKey(AES_KEY), true);
  assert.equal(validEncodingAesKey('short'), false);
  const parsed = parseRuliuCredential(JSON.stringify({
    appKey: ' ak ',
    appSecret: ' secret ',
    checkToken: ' token ',
    encodingAESKey: AES_KEY,
    agentId: '123',
    apiHost: 'http://apiin.im.baidu.com/',
  }));
  assert.deepEqual(parsed, {
    appKey: 'ak',
    appSecret: 'secret',
    checkToken: 'token',
    encodingAESKey: AES_KEY,
    agentId: '123',
    apiHost: 'http://apiin.im.baidu.com',
  });
  assert.throws(() => parseRuliuCredential('not json'), { code: 'ruliu-invalid-credentials' });
  assert.throws(() => parseRuliuCredential({
    appKey: 'ak', appSecret: 'secret', checkToken: 'token', encodingAESKey: '',
  }), /EncodingAESKey/);
  assert.throws(() => parseRuliuCredential({
    appKey: 'ak', appSecret: 'secret', checkToken: 'token', encodingAESKey: AES_KEY, agentId: 'abc',
  }), /Agent ID/);
});

test('callback URL derives from an explicit base or the LAN address', () => {
  assert.equal(
    resolveRuliuCallbackUrl({
      callbackBaseUrl: 'http://10.1.2.3:30988/',
      botId: 'ruliu_test',
    }),
    'http://10.1.2.3:30988/dsh-im-ruliu/ruliu_test',
  );
  assert.equal(
    resolveRuliuCallbackUrl({
      callbackListenPort: 30988,
      botId: 'ruliu_test',
      interfaces: {
        en0: [{ family: 'IPv4', internal: false, address: '10.9.8.7' }],
        docker0: [{ family: 'IPv4', internal: false, address: '192.168.99.1' }],
      },
    }),
    'http://10.9.8.7:30988/dsh-im-ruliu/ruliu_test',
  );
  assert.equal(resolveRuliuCallbackUrl({ botId: 'x', interfaces: {} }), null);
});

test('webhook challenge verifies md5(rn + timestamp + checkToken) and echoes', async () => {
  const server = new RuliuCallbackServer({ host: '127.0.0.1', port: 0 });
  const api = makeApi({ fetchImpl: async () => { throw new Error('no network'); } });
  server.registerRoute({
    botId: 'ruliu_test',
    path: '/dsh-im-ruliu/ruliu_test',
    onRequest: (request, raw) => api.parseInbound(request, raw),
  });
  await server.start();
  try {
    const url = `http://127.0.0.1:${server.actualPort}/dsh-im-ruliu/ruliu_test`;
    const timestamp = '1700000000';
    const rn = 'request-nonce';
    const form = new URLSearchParams({
      echostr: 'echo-ok',
      signature: md5(`${rn}${timestamp}${CHECK_TOKEN}`),
      timestamp,
      rn,
    });
    const ok = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'echo-ok');

    const bad = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...Object.fromEntries(form), signature: 'deadbeef' }).toString(),
    });
    assert.equal(bad.status, 403);
  } finally {
    await server.stop();
  }
});

test('private and group payloads decrypt into normalized Ruliu messages', () => {
  const api = makeApi();
  const privateRaw = '{"MsgId":1859713223686736431,"FromUserId":123456,"MsgType":"Text","Content":"你好"}';
  const form = new URLSearchParams({
    messageJson: JSON.stringify({ Encrypt: encrypt(privateRaw) }),
  });
  const direct = api.parseInbound(
    { headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' } },
    form.toString(),
  );
  assert.equal(direct.kind, 'message');
  assert.equal(direct.chatType, 'private');
  assert.equal(direct.chatId, 'private:123456');
  assert.equal(direct.targetId, '123456');
  assert.equal(direct.senderId, '123456');
  assert.equal(direct.messageId, '1859713223686736431');
  assert.equal(direct.text, '你好');

  const groupRaw = '{"groupid":1859713223686736432,"message":{"header":{"fromuserid":"user-1","msgtype":"text"},"body":[{"type":"TEXT","content":"群消息"}]}}';
  const group = api.parseInbound(
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
    encrypt(groupRaw),
  );
  assert.equal(group.kind, 'message');
  assert.equal(group.chatType, 'group');
  assert.equal(group.chatId, 'group:1859713223686736432');
  assert.equal(group.targetId, '1859713223686736432');
  assert.equal(group.senderId, 'user-1');
  assert.equal(group.text, '群消息');
});

test('image and file fields become inbound media descriptors', () => {
  const api = makeApi();
  const privateImageRaw = '{"MsgId":1859713223686736441,"FromUserId":"user-1","MsgType":"image","PicUrl":"https://xp2.im.baidu.com/a.png"}';
  const privateImage = api.parseInbound(
    { headers: { 'content-type': 'application/x-www-form-urlencoded' } },
    new URLSearchParams({ messageJson: JSON.stringify({ Encrypt: encrypt(privateImageRaw) }) }).toString(),
  );
  assert.equal(privateImage.kind, 'message');
  assert.equal(privateImage.text, '');
  assert.deepEqual(privateImage.images, [{ url: 'https://xp2.im.baidu.com/a.png' }]);
  assert.deepEqual(privateImage.files, []);

  const privateFileRaw = '{"MsgId":1859713223686736442,"FromUserId":"user-1","MsgType":"file","FileName":"report.pdf","FileUrl":"https://api.im.baidu.com/file/report.pdf","FileSize":1234}';
  const privateFile = api.parseInbound(
    { headers: { 'content-type': 'application/x-www-form-urlencoded' } },
    new URLSearchParams({ messageJson: JSON.stringify({ Encrypt: encrypt(privateFileRaw) }) }).toString(),
  );
  assert.equal(privateFile.kind, 'message');
  assert.deepEqual(privateFile.images, []);
  assert.deepEqual(privateFile.files, [{
    url: 'https://api.im.baidu.com/file/report.pdf',
    name: 'report.pdf',
    size: 1234,
  }]);

  const groupMediaRaw = '{"groupid":1859713223686736443,"message":{"header":{"fromuserid":"user-2","msgtype":"mixed"},"body":[{"type":"TEXT","content":"看下附件"},{"type":"IMAGE","downloadurl":"https://e4hi.im.baidu.com/b.jpg"},{"type":"FILE","downloadurl":"https://e4hi.im.baidu.com/c.zip","filename":"c.zip"}]}}';
  const groupMedia = api.parseInbound(
    { headers: { 'content-type': 'text/plain' } },
    encrypt(groupMediaRaw),
  );
  assert.equal(groupMedia.kind, 'message');
  assert.equal(groupMedia.text, '看下附件');
  assert.deepEqual(groupMedia.images, [{ url: 'https://e4hi.im.baidu.com/b.jpg' }]);
  assert.deepEqual(groupMedia.files, [{
    url: 'https://e4hi.im.baidu.com/c.zip',
    name: 'c.zip',
  }]);
});

test('decrypt fails safely when the AES key differs from Ruliu', () => {
  const api = makeApi();
  const wrongKey = Buffer.from('fedcba9876543210').toString('base64url');
  const other = makeApi({ encodingAESKey: wrongKey });
  const raw = '{"MsgId":1,"FromUserId":"u","MsgType":"Text","Content":"x"}';
  const form = new URLSearchParams({
    messageJson: JSON.stringify({ Encrypt: encrypt(raw) }),
  });
  const parsed = other.parseInbound(
    { headers: { 'content-type': 'application/x-www-form-urlencoded' } },
    form.toString(),
  );
  assert.equal(parsed.kind, 'reply');
  assert.equal(parsed.status, 500);
  assert.equal(parsed.body, 'decryption failed');
  assert.notEqual(api, other);
  assert.equal(aesEcbDecrypt(encrypt('roundtrip'), AES_KEY), 'roundtrip');
});

test('sendText exchanges an access token and posts private and group messages', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/api/v1/auth/app_access_token')) {
      return new Response(JSON.stringify({
        code: 'ok',
        data: { app_access_token: 'access-token', expire: 7200 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = makeApi({ agentId: '42', messageFormat: 'md', fetchImpl });
  await api.sendText('private:user-123', 'hello');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.im.baidu.com/api/v1/auth/app_access_token');
  const tokenBody = JSON.parse(requests[0].init.body);
  assert.equal(tokenBody.app_key, 'app-key');
  assert.equal(tokenBody.app_secret, md5('app-secret'));
  const privateRequest = requests[1];
  assert.equal(privateRequest.url, 'https://api.im.baidu.com/api/v1/app/message/send');
  assert.equal(privateRequest.init.headers.authorization, 'Bearer-access-token');
  const privateBody = JSON.parse(privateRequest.init.body);
  assert.equal(privateBody.touser, 'user-123');
  assert.equal(privateBody.msgtype, 'md');
  assert.equal(privateBody.md.content, 'hello');
  assert.equal(privateBody.agentid, 42);

  await api.sendText('group:987', 'group hello');
  assert.equal(requests.length, 3);
  const groupRequest = requests[2];
  assert.equal(groupRequest.url, 'https://api.im.baidu.com/api/v1/robot/msg/groupmsgsend');
  const groupBody = JSON.parse(groupRequest.init.body);
  assert.equal(groupBody.message.header.toid, 987);
  assert.equal(groupBody.message.header.totype, 'GROUP');
  assert.equal(groupBody.message.header.msgtype, 'MD');
  assert.equal(groupBody.message.header.agentid, 42);
  assert.equal(groupBody.message.body[0].content, 'group hello');
});

test('invalid application credentials surface a safe public error', async () => {
  const api = makeApi({
    fetchImpl: async () => new Response(JSON.stringify({
      code: 'auth.invalidAppSecret',
      msg: 'invalid app secret',
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(() => api.getAccessToken(), (error) => (
    error.code === 'ruliu-invalid-credentials'
    && error.message === '如流应用凭证校验失败，请检查 AppKey 和 AppSecret。'
  ));
});

test('sendImage posts base64 image payloads for private and group chats', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/api/v1/auth/app_access_token')) {
      return new Response(JSON.stringify({
        code: 'ok',
        data: { app_access_token: 'access-token', expire: 7200 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = makeApi({ agentId: '42', fetchImpl });
  await api.sendImage('private:user-9', 'AAAA');
  assert.equal(requests.length, 2);
  const privateRequest = requests[1];
  assert.equal(privateRequest.url, 'https://api.im.baidu.com/api/v1/app/message/send');
  const privateBody = JSON.parse(privateRequest.init.body);
  assert.equal(privateBody.touser, 'user-9');
  assert.equal(privateBody.msgtype, 'image');
  assert.equal(privateBody.image.content, 'AAAA');
  assert.equal(privateBody.agentid, 42);

  await api.sendImage('group:987', 'BBBB');
  assert.equal(requests.length, 3);
  const groupRequest = requests[2];
  assert.equal(groupRequest.url, 'https://api.im.baidu.com/api/v1/robot/msg/groupmsgsend');
  const groupBody = JSON.parse(groupRequest.init.body);
  assert.equal(groupBody.message.header.toid, 987);
  assert.equal(groupBody.message.header.msgtype, 'IMAGE');
  assert.equal(groupBody.message.header.agentid, 42);
  assert.deepEqual(groupBody.message.body, [{ type: 'IMAGE', content: 'BBBB' }]);
});

test('small PNG images pass through as raw base64 and empty files fail safely', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
    'base64',
  );
  assert.equal(
    await prepareRuliuImageBase64({ bytes: png, mediaType: 'image/png', fileName: 'pixel.png' }),
    png.toString('base64'),
  );
  await assert.rejects(
    () => prepareRuliuImageBase64({ bytes: Buffer.alloc(0), mediaType: 'image/png' }),
    (error) => error.code === 'artifact-empty',
  );
});

test('plaintext WebSocket payloads normalize like decrypted webhook payloads', () => {
  const api = makeApi();
  const direct = api.parsePlainPayload({
    MsgId: '1859713223686736501',
    FromUserId: 'user-1',
    MsgType: 'Text',
    Content: '来自长连接',
  }, { chatType: 'private' });
  assert.equal(direct.kind, 'message');
  assert.equal(direct.chatType, 'private');
  assert.equal(direct.chatId, 'private:user-1');
  assert.equal(direct.text, '来自长连接');

  const group = api.parsePlainPayload({
    groupid: '1859713223686736502',
    message: {
      header: { fromuserid: 'user-2', msgtype: 'image' },
      body: [
        { type: 'TEXT', content: '看图' },
        { type: 'IMAGE', downloadurl: 'https://e4hi.im.baidu.com/ws.png' },
      ],
    },
  }, { chatType: 'group' });
  assert.equal(group.kind, 'message');
  assert.equal(group.chatType, 'group');
  assert.equal(group.chatId, 'group:1859713223686736502');
  assert.equal(group.text, '看图');
  assert.deepEqual(group.images, [{ url: 'https://e4hi.im.baidu.com/ws.png' }]);
});

test('enableWebSocket switches the bot to long-connection mode', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/api/v1/auth/app_access_token')) {
      return new Response(JSON.stringify({
        code: 'ok',
        data: { app_access_token: 'access-token', expire: 7200 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 200, msg: 'success' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = makeApi({ fetchImpl });
  const result = await api.enableWebSocket({ token: CHECK_TOKEN });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 2);
  const request = requests[1];
  assert.equal(request.url, 'https://api.im.baidu.com/api/v1/imRobot/updateReCallUrl');
  assert.equal(request.init.headers.authorization, 'Bearer-access-token');
  const body = JSON.parse(request.init.body);
  assert.deepEqual(body, {
    enWebSocket: 1,
    receiveMsgState: 1,
    token: CHECK_TOKEN,
  });
});

test('message detail resolves Ruliu native face placeholders', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (String(url).endsWith('/api/v1/auth/app_access_token')) {
      return new Response(JSON.stringify({
        code: 'ok',
        data: { app_access_token: 'access-token', expire: 7200 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      code: 'ok',
      data: {
        code: 200,
        message: 'ok',
        data: {
          items: [{
            msgType: 'text',
            subType: 'mixed',
            msgId: '1000000000000000001',
            content: { blocks: [{ type: 'face', id: 'd137', name: '送花花' }] },
          }],
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const api = makeApi({ agentId: '12345', fetchImpl });
  const item = await api.getMessageDetail({
    fromId: 'user-1',
    receiverId: 12345,
    receiverType: 7,
    msgId: '1000000000000000001',
  });
  assert.equal(item.msgType, 'text');
  assert.equal(replaceFacePlaceholders('[表情]', item.content.blocks), '[送花花]');
  assert.equal(replaceFacePlaceholders('收到[表情]谢谢', item.content.blocks), '收到[送花花]谢谢');
  assert.equal(replaceFacePlaceholders('普通消息', item.content.blocks), '普通消息');
  assert.equal(requests.length, 2);
  const detailRequest = requests[1];
  const detailUrl = new URL(detailRequest.url);
  assert.equal(detailUrl.pathname, '/api/v1/im/message/getSingleMsg');
  assert.equal(detailUrl.searchParams.get('fromId'), 'user-1');
  assert.equal(detailUrl.searchParams.get('receiverId'), '12345');
  assert.equal(detailUrl.searchParams.get('receiverType'), '7');
  assert.equal(detailUrl.searchParams.get('msgId'), '1000000000000000001');
  assert.equal(detailRequest.init.headers.authorization, 'Bearer-access-token');
});
