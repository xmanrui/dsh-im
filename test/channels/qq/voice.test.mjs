import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { loadSilkWasm, pcmToWav } from '@tencent-connect/qqbot-nodejs/protocol';

import { sendQqVoice } from '../../../src/channels/qq/qq-bridge.mjs';
import { prepareQqVoice } from '../../../src/channels/qq/voice.mjs';
import { sendMaterializedArtifact } from '../../../src/channels/shared/semantic/artifact-delivery.mjs';
import { keepEventLoopAlive } from '../../helpers/loop-keeper.mjs';

keepEventLoopAlive();
const silk = await loadSilkWasm();
const header = Buffer.from('\x02#!SILK_V3');
// One 20 ms frame of silence encoded by silk-wasm at 24 kHz.
const packet = Buffer.from('0b00e9b7038144fe03742cfb7f', 'hex');
const silent = { mediaType: 'audio/silk', bytes: Buffer.concat([header, packet]) };
const noFfmpeg = { getFfmpeg: () => null, maxSeconds: 1 };

function wav(samples = 24_000) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2);
  return { mediaType: 'audio/wav', bytes: pcmToWav(pcm, 24_000) };
}

test('QQ accepts complete native SILK through the exact limit without a decoder', async () => {
  const bytes = Buffer.concat([header, ...Array(50).fill(packet)]);
  const prepared = await prepareQqVoice({ ...silent, bytes }, noFfmpeg);
  assert.equal(prepared.buffer, bytes);
  assert.deepEqual(await prepareQqVoice({ ...silent, bytes: Buffer.concat([bytes, packet]) }, noFfmpeg),
    { reason: 'duration' });
  for (const invalid of [header, bytes.subarray(0, -1), Buffer.concat([header, Buffer.from([255, 255])])]) {
    assert.equal((await prepareQqVoice({ ...silent, bytes: invalid })).reason, 'invalid-silk');
  }
  assert.equal((await prepareQqVoice({ ...silent, bytes: Buffer.alloc(20 * 1024 * 1024 + 1) })).reason, 'size');
  assert.equal((await prepareQqVoice({ ...silent, mediaType: 'audio/ogg' }, noFfmpeg)).reason, 'no-decoder');
});

test('QQ converts PCM WAV offline and falls back instead of cutting off the end', { skip: !silk }, async () => {
  const file = wav();
  const original = Buffer.from(file.bytes);
  const { buffer } = await prepareQqVoice(file, noFfmpeg);
  assert.ok(buffer.subarray(0, 10).equals(header));
  assert.equal((await silk.decode(buffer, 24_000)).data.length, 48_000);
  assert.deepEqual(file.bytes, original);
  assert.equal((await prepareQqVoice(wav(24_001), noFfmpeg)).reason, 'duration');
  file.bytes.writeUInt32LE(1, 24);
  assert.equal((await prepareQqVoice(file, noFfmpeg)).reason, 'decode');
});

test('QQ decodes MP3 in bounded chunks without ffmpeg', { skip: !silk }, async (t) => {
  if (!await import('mpg123-decoder').catch(() => null)) return t.skip('optional MP3 decoder absent');
  // MPEG-1 Layer III, 32 kbps, mono, 44100 Hz, empty side information for silence.
  const frame = Buffer.alloc(104);
  frame.set([0xff, 0xfb, 0x10, 0xc0]);
  const mp3 = { mediaType: 'audio/mpeg', bytes: Buffer.concat(Array(8).fill(frame)) };
  const { buffer } = await prepareQqVoice(mp3, noFfmpeg);
  assert.equal(silk.isSilk(buffer), true);
  assert.equal((await silk.decode(buffer, 24_000)).data.length, 10_560);
  const long = { ...mp3, bytes: Buffer.concat(Array(160).fill(frame)) };
  assert.equal((await prepareQqVoice(long, noFfmpeg)).reason, 'duration');
});

test('QQ sends playable voice with the actual SDK in both passive reply scopes', { skip: !silk }, async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/app/getAppAccessToken') {
      res.end(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }));
      return;
    }
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.end(JSON.stringify(req.url.endsWith('/files')
      ? { file_uuid: 'local', file_info: 'audio-reference', ttl: 0 }
      : { id: 'voice-message' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const bot = new QQBot({
    appId: 'voice-test', appSecret: 'test', baseUrl, tokenBaseUrl: baseUrl,
    logger: { error() {}, warn() {}, info() {}, debug() {} },
  });
  t.after(() => bot.stop());
  for (const [scope, route] of [['c2c', 'users'], ['group', 'groups']]) {
    const target = { scope, targetId: 'test-target', msgId: 'original-' + scope };
    const response = await sendQqVoice(bot, target, wav(12_000));
    assert.equal(response.message.id, 'voice-message');
    assert.equal(requests.length, 2);
    const [upload, reply] = requests.splice(0);
    assert.equal(upload.path, '/v2/' + route + '/test-target/files');
    assert.equal(upload.body.file_type, 3);
    assert.equal(upload.body.srv_send_msg, false);
    const bytes = Buffer.from(upload.body.file_data, 'base64');
    assert.ok(bytes.subarray(0, header.length).equals(header));
    assert.equal((await silk.decode(bytes, 24_000)).data.length, 24_000);
    assert.equal(reply.path, '/v2/' + route + '/test-target/messages');
    assert.equal(reply.body.msg_type, 7);
    assert.equal(reply.body.msg_id, target.msgId);
    assert.equal(reply.body.media.file_info, 'audio-reference');
  }
});

test('QQ never duplicates a timed-out or cancelled voice, or retries a permission or quota error', async () => {
  for (const [status, code] of [[0, 'artifact-delivery-uncertain'], [403, 'artifact-permission-required'],
    [429, 'artifact-rate-limited'], [500, 'artifact-delivery-uncertain']]) {
    let files = 0;
    const bot = { sendVoice: async () => {
      if (!status) return new Promise(() => {});
      throw Object.assign(new Error('private detail'), { httpStatus: status });
    } };
    await assert.rejects(sendMaterializedArtifact(silent, {
      sendVoice: (file) => sendQqVoice(bot, {}, file, { timeoutMs: 20 }),
      sendFile: () => { files++; },
    }), { code });
    assert.equal(files, 0);
  }
  const controller = new AbortController();
  const { signal } = controller;
  let calls = 0;
  const bot = { sendVoice: async () => { calls++; controller.abort(); } };
  await assert.rejects(sendMaterializedArtifact(silent, {
    signal, sendVoice: (file) => sendQqVoice(bot, {}, file, { signal }),
    sendFile: () => { calls++; },
  }), { name: 'AbortError' });
  await assert.rejects(sendQqVoice(bot, {}, silent, { signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('QQ can fall back before dispatch but cancellation stops preparation and file delivery', async () => {
  const file = wav();
  const original = Buffer.from(file.bytes);
  const calls = [];
  const bot = { sendVoice: async () => { calls.push('voice'); } };
  const sendFile = (value) => {
    assert.deepEqual(value.bytes, original);
    calls.push('file');
    return { id: 'original' };
  };
  // Even the pure WASM encoder needs an asynchronous worker startup.
  const outcome = await sendMaterializedArtifact(file, {
    sendVoice: (value) => sendQqVoice(bot, {}, value, { timeoutMs: 1 }),
    sendFile,
  });
  assert.equal(outcome.presentation, 'file');
  const controller = new AbortController();
  const { signal } = controller;
  const pending = sendMaterializedArtifact(file, {
    signal, sendVoice: (value) => sendQqVoice(bot, {}, value, { signal }), sendFile,
  });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(calls, ['file']);
});

test('audio stays an ordinary file on channels without an explicit voice adapter', async () => {
  const file = wav();
  const outcome = await sendMaterializedArtifact(file, {
    sendFile: (original) => { assert.equal(original, file); return 'ordinary-file'; },
    sendImage: () => assert.fail('unexpected image on audio input'),
    sendVideo: () => assert.fail('unexpected video on audio input'),
  });
  assert.deepEqual(outcome, { presentation: 'file', result: 'ordinary-file' });
});
