import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionChannelProjection as projection } from '../plugin-src/host/session-channel-projection.mjs';
import { SESSION_CHANNEL_LABELS } from '../src/channels/shared/session-channel-labels.mjs';

const uuid = '00000000-0000-4000-8000-000000000000';
const message = (channel, seq = 0) => ({
  type: 'user/message', seq,
  data: { source: { kind: 'user', rpcId: `${channel}-${uuid}` } },
});
const title = (value, kind = 'user') => ({
  type: 'session/title',
  data: { title: value, source: { kind }, messageSeqs: kind === 'user' ? [] : [0] },
});
const start = (id = 'host-id') => projection.init({ id }, 0);
const view = (state) => projection.wire.viewSchema.parse(projection.wire.view(state));

test('all supported IM prompts and steering messages project only the channel', () => {
  for (const channel of Object.keys(SESSION_CHANNEL_LABELS)) {
    for (const prefix of [channel, `${channel}-steer`]) {
      const state = projection.apply(start(), message(prefix));
      assert.equal(view(state), channel);
      assert.equal(projection.apply(state, message('slack', 2)), state);
    }
  }
});

test('manual and generated titles remain unchanged through later prompts, replay and checkpoint restore', () => {
  const log = [title('初始标题'), message('feishu', 1), title('自动标题', 'provider'),
    title('飞书 · 自动标题', 'provider'), title('红薯'), message('feishu', 5)];
  const original = structuredClone(log);
  const state = log.reduce(projection.apply, start());
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(state)));
  for (const current of [state, restored, original.reduce(projection.apply, start())]) {
    assert.equal(view(current), 'feishu');
    assert.equal(projection.apply(current, title('新名字')), current);
    assert.equal(projection.apply(current, message('feishu', 6)), current);
  }
  assert.deepEqual(log, original);
});

test('Web titles, message content, malformed RPC ids and non-user messages never identify a channel', () => {
  const state = start();
  for (const event of [title('飞书 · 红薯'), message('browser'), message('unknown'),
    { type: 'user/message', seq: 0, data: { source: { kind: 'user', rpcId: 'weixin-invalid' } } },
    { type: 'user/message', seq: 0, data: { source: { kind: 'subagent', rpcId: `feishu-${uuid}` } } },
    { type: 'user/message', seq: 0, data: { content: `feishu-${uuid}` } }]) {
    assert.equal(projection.apply(state, event), state);
    assert.equal(view(state), null);
  }
});

test('legacy ids yield to real IM origins, forks require a child-owned message', () => {
  const old = start('weixin-old-id');
  assert.equal(view(old), 'weixin');
  assert.equal(view(projection.apply(old, message('dingtalk'))), 'dingtalk');
  const header = { id: 'weixin-child', parentSession: 'weixin-parent' };
  const fork = projection.init(header, 3);
  assert.equal(view(projection.apply(fork, message('weixin', 2))), null);
  assert.equal(view(projection.apply(fork, message('telegram', 3))), 'telegram');
  assert.equal(view(projection.apply(projection.init(header), message('weixin'))), null);
});

test('invalid cached states and unknown wire values are rejected', () => {
  for (const value of [null, {}, { from: -1, channel: null }, { from: 0, channel: 'constructor' }]) {
    assert.throws(() => projection.stateSchema.parse(value), TypeError);
  }
  assert.throws(() => projection.wire.viewSchema.parse('unknown'), TypeError);
});
