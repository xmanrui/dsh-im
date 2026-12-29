import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuHarnessBridge } from '../../../src/channels/feishu/bridge.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const flush = async () => { for (let i = 0; i < 8; i++) await tick(); };

const TOPIC = 'group:chat-1:thread:thread-1';
const DM = 'p2p:ou_owner';
const MANAGED = 'p2p:ou_owner:managed:om_private';
const SESSION = 'session';
const OTHER_SESSION = 'session-2';

// A real goal round's user/message carries no `data.turn`; only the
// turn/start right before it does.
const goal = (round = 1, seq = 100) => ({
  type: 'user/message',
  seq,
  surfaceOp: 'append',
  data: {
    source: { kind: 'goal', goalId: 'goal-1', revision: 1, round },
    content: [{
      type: 'text',
      text: `<goal_round>\nObjective: "keep building the service"\nRound: ${round}/256\n\nContinue working toward the objective.`,
    }],
  },
});
const start = (turn = 4, seq = 99) => ({ type: 'turn/start', seq, data: { turn } });
const tool = (turn = 4, seq = 102) => ({
  type: 'tool/call', seq, data: { turn, name: 'bash', arguments: '{"command":"ls"}' },
});
const answer = (text, turn = 4, seq = 103) => ({
  type: 'assistant/message',
  seq,
  surfaceOp: 'append',
  data: { turn, step: 1, message: { content: [{ type: 'text', text }] } },
});
const end = (turn = 4, seq = 104, kind = 'completed') => ({
  type: 'turn/end', seq, data: { turn, reason: { kind } },
});

async function fixture(t, {
  resolver = async () => [],
  keys = [[TOPIC, 'chat-1', 'om-topic-1']],
  failPatchWhen = null,
  replyResult = null,
  requestTimeoutMs,
  delay = async () => {},
} = {}) {
  let listener;
  const controller = new AbortController();
  const creates = [];
  const replies = [];
  const patches = [];
  const visible = new Map();
  const bindings = new Map(keys.map(([key, , , sessionId]) => [key, sessionId ?? SESSION]));
  const state = {
    sessionFor: key => bindings.get(key),
    snapshot: () => ({ sessions: Object.fromEntries(bindings) }),
    topicRootFor: id => id === 'omt_private' ? { chatId: 'oc_dm', rootMessageId: 'om_private' } : null,
    hasSeen: () => false,
    markSeen: async () => {},
    keysWatching: () => [],
    watchEntry: () => undefined,
    setMirror: async () => {},
    clearMirror: async () => {},
    mirrorEntries: () => [],
  };
  const harness = {
    ask: async () => 'IM answer',
    watchHarnessEvents: ({ onSessionEvent, signal }) => {
      listener = onSessionEvent;
      return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    rpc: async () => ({ events: [], hasMore: false }),
    ensureRunning: async () => true,
    sessionExists: async () => true,
  };
  const bridge = new FeishuHarnessBridge({
    botId: 'bot-a',
    harness,
    state,
    status: {},
    channel: {},
    signal: controller.signal,
    allowedSenderOpenIds: new Set(['ou_owner']),
    logger: { warn() {}, debug() {}, error() {} },
    sessionSyncTargetsFor: resolver,
    stepPushClock: { now: () => Date.now(), delay },
    requestTimeoutMs,
    client: {
      im: {
        v1: {
          message: {
            create: async request => {
              creates.push(structuredClone(request));
              const id = `card-${creates.length}`;
              visible.set(id, request.data.content);
              return { code: 0, data: { message_id: id } };
            },
            patch: async request => {
              if (failPatchWhen && String(request.data.content).includes(failPatchWhen)) {
                throw new Error('230099 invalid image keys (simulated)');
              }
              patches.push(structuredClone(request));
              visible.set(request.path.message_id, request.data.content);
              return { code: 0 };
            },
            reply: async request => {
              replies.push(structuredClone(request));
              const id = `reply-${replies.length}`;
              visible.set(id, request.data.content);
              if (replyResult) return replyResult(request);
              return { code: 0, data: { message_id: id } };
            },
          },
        },
      },
    },
  });
  t.after(() => controller.abort());
  await flush();
  for (const [key, chatId, replyToMessageId] of keys) {
    bridge.rememberConversationRoute(key, { chatId, replyToMessageId });
  }
  const emit = (event, sessionId = SESSION) => listener({ sessionId, event });
  const drain = async () => {
    await bridge.waitForIdle();
    await flush();
  };
  const cardFor = id => visible.get(id) ?? '';
  return {
    bridge, harness, emit, drain, creates, replies, patches, visible, cardFor,
    abort: () => controller.abort(),
    bind: (key, sessionId) => bindings.set(key, sessionId),
  };
}

const syncedTarget = { channel: 'feishu', botId: 'bot-a', openId: 'ou_owner', targetId: 'owner' };

const stepStart = (seq = 100, step = 1, turn = 4) => ({
  type: 'step/start', seq, data: { turn, step },
});
const notice = (seq = 101) => ({
  type: 'user/message', seq, surfaceOp: 'append', data: {
    source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'private raw tool output' }],
  },
});
const contextSnapshot = (seq = 102) => ({
  type: 'user/message', seq, surfaceOp: 'append', data: {
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'private injected context' }],
  },
});

test('background jobs keep their initiating topic across interleaved asks on one Session', async t => {
  const f = await fixture(t, { keys: [[MANAGED, 'oc_dm', 'om_dm'], [TOPIC, 'chat-1', 'om_group']] });
  const origins = new Map();
  let turn = 0;
  let seq = 0;
  const emit = event => f.emit({ ...event, seq: ++seq });
  f.harness.imInputOrigin = (sessionId, rpcId) => sessionId === SESSION ? origins.get(rpcId) : null;
  f.harness.ask = async (_sessionId, _text, options) => {
    const current = ++turn;
    const rpcId = 'rpc-' + current;
    const callId = 'call-' + current;
    origins.set(rpcId, { route: options.imReplyRoute });
    emit(start(current));
    emit({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId } } });
    emit({ type: 'tool/call', data: { turn: current, callId, name: 'bash' } });
    emit({ type: 'job/registered', data: { jobId: 'bash-' + current, toolCall: { callId } } });
    emit(end(current));
    return 'started';
  };
  for (const [chat_type, chat_id, thread_id, message_id] of [
    ['group', 'chat-1', 'thread-1', 'om_g'],
    ['p2p', 'oc_dm', 'omt_private', 'om_p'],
  ]) {
    await f.bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id, chat_type, chat_id, thread_id, message_type: 'text',
        content: JSON.stringify({ text: 'start' }) },
    });
    await f.drain();
  }
  assert.equal(turn, 2);
  const before = f.replies.length;
  // A newer message from the same topic must not replace the question anchor.
  f.bridge.rememberConversationRoute(TOPIC, { chatId: 'chat-1', replyToMessageId: 'om_new' });
  for (const job of [1, 2]) {
    const current = ++turn;
    emit(start(current));
    emit(stepStart(0, 1, current));
    emit({ ...notice(), data: { ...notice().data, content: [
      { type: 'text', text: 'background job bash-' + job + ' (bash: test) finished' },
    ] } });
    emit(answer('finished job ' + job, current));
    emit(end(current));
  }
  await f.drain();
  const replies = f.replies.slice(before);
  assert.deepEqual(replies.map(r => [r.path.message_id, r.data.reply_in_thread]), [
    ['om_g', true], ['om_p', true],
  ]);
  assert.match(replies[0].data.content, /finished job 1/);
  assert.match(replies[1].data.content, /finished job 2/);

  // A single synthesized answer may contain results from both origins. It
  // cannot safely be attributed to the first notice alone.
  emit(start(++turn));
  emit(stepStart(0, 1, turn));
  for (const jobId of ['bash-1', 'bash-2']) {
    emit({ ...notice(), data: { source: { ...notice().data.source, jobId } } });
  }
  emit(answer('combined', turn));
  emit(end(turn));
  await f.drain();
  assert.equal(f.replies.length, before + 2);

  // Switching the initiating topic must not redirect a known job to the
  // remaining binding just because that one would now be unique.
  f.bind(TOPIC, OTHER_SESSION);
  emit(start(++turn));
  emit(stepStart(0, 1, turn));
  emit({ ...notice(), data: { source: { ...notice().data.source, jobId: 'bash-1' } } });
  emit(answer('late group output', turn));
  emit(end(turn));
  await f.drain();
  assert.equal(f.replies.length, before + 2);
});

test('adding a second binding before an unidentified job ends invalidates implicit delivery', async t => {
  const f = await fixture(t);
  for (const event of [start(), stepStart(), notice()]) f.emit(event);
  await f.drain();
  f.bind(MANAGED, SESSION);
  f.emit(answer('unattributed'));
  f.emit(end());
  await f.drain();
  assert.equal(f.replies.length, 0);
  assert.equal(f.creates.length, 0);
});

test('unknown wakeups cannot go to the only warm chat when another bot owns a binding', async t => {
  const f = await fixture(t);
  f.harness.isSessionShared = async id => id === SESSION;
  for (const event of [start(), stepStart(), notice(), answer('private job'), end()]) f.emit(event);
  await f.drain();
  assert.equal(f.replies.length, 0);
});

test('a continuation without an identified origin cannot broadcast to a shared Session', async t => {
  const f = await fixture(t, { keys: [[MANAGED, 'oc_dm', 'om_dm'], [TOPIC, 'chat-1', 'om_group']] });
  for (const event of [start(), stepStart(), notice(), answer('private job'), end(),
    start(5, 199), goal(1, 200), answer('private goal', 5, 202), end(5, 203)]) f.emit(event);
  await f.drain();
  assert.equal(f.replies.length, 0);
  assert.equal(f.creates.length, 0);
});

test('a tool-jobs wakeup delivers its final answer once, in the original topic', async t => {
  const f = await fixture(t);
  const events = [
    start(), stepStart(), contextSnapshot(101), notice(102), contextSnapshot(103),
    answer('查询中，不是最终结果', 4, 104), tool(4, 105), stepStart(106, 2),
    { ...answer('后台任务结果：42', 4, 107), data: {
      ...answer('后台任务结果：42').data, step: 2,
    } }, end(4, 108),
  ];
  events.slice(0, -1).forEach(event => f.emit(event));
  await f.drain();
  assert.equal(f.replies.length, 0, 'no partial output is sent');
  f.emit(events.at(-1));
  await f.drain();
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].path.message_id, 'om-topic-1');
  assert.equal(f.replies[0].data.reply_in_thread, true);
  assert.match(f.cardFor('reply-1'), /后台任务结果：42/);
  assert.doesNotMatch(f.cardFor('reply-1'), /查询中|目标自动续跑|private/);
  events.forEach(event => f.emit(event));
  await f.drain();
  assert.equal(f.replies.length, 1, 'a replay of the whole wakeup cannot duplicate it');
});

test('a tool-jobs completion does not deliver into a rebound conversation', async t => {
  const f = await fixture(t);
  f.emit(start());
  f.emit(stepStart());
  f.emit(notice());
  await f.drain();
  f.bind(TOPIC, OTHER_SESSION);
  f.emit(answer('old session background result'));
  f.emit(end());
  await f.drain();
  assert.equal(f.replies.length, 0);
});

for (const done of ['stopped', 'lost end']) {
  test(`a ${done} background turn does not send a partial answer`, async t => {
    const f = await fixture(t);
    [start(), stepStart(), notice(), answer('partial')].forEach(event => f.emit(event));
    if (done === 'stopped') {
      f.emit(end(4, 104, 'stopped'));
    } else {
      [start(5, 199), stepStart(200, 1, 5), notice(201), answer('fresh', 5, 202), end(5, 203)]
        .forEach(event => f.emit(event));
    }
    await f.drain();
    assert.doesNotMatch([...f.visible.values()].join('\n'), /partial/);
    assert.equal(f.replies.length, done === 'stopped' ? 0 : 1);
  });
}

test('a job notice injected into an active IM ask does not open a second delivery', async t => {
  const f = await fixture(t, { keys: [[DM, 'oc_dm', 'om-dm-1']] });
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.harness.ask = () => new Promise(resolve => { enter(resolve); });
  const accepted = f.bridge.accept({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: { message_id: 'im-1', message_type: 'text', chat_type: 'p2p',
      chat_id: 'oc_dm', content: JSON.stringify({ text: '人正在提问' }) },
  });
  const deliver = await entered;
  [start(), stepStart(), contextSnapshot(101),
    { type: 'user/message', seq: 102, surfaceOp: 'append', data: { source: { kind: 'user' } } },
    tool(4, 103), stepStart(104, 2), notice(105), answer('一次 IM 回答', 4, 106), end(4, 107),
  ].forEach(event => f.emit(event));
  deliver('一次 IM 回答');
  await accepted;
  await f.drain();
  assert.equal([...f.visible.values()].filter(text => text.includes('一次 IM 回答')).length, 1);
});

test('a synced DM owns the wakeup once and does not echo the notice or runtime context', async t => {
  const f = await fixture(t, { keys: [[DM, 'ou_owner', 'om-dm-1']], resolver: async () => [syncedTarget] });
  [start(), stepStart(), notice(), contextSnapshot(), answer('镜像结果'), end()].forEach(event => f.emit(event));
  await f.drain();
  assert.equal(f.replies.length, 0);
  assert.equal(f.creates.length, 1);
  assert.match(f.cardFor('card-1'), /镜像结果/);
  assert.doesNotMatch(f.cardFor('card-1'), /private/);
});

for (const error of ['rejected', 'lost acknowledgement', 'missing acknowledgement', 'timeout']) {
  test(`a ${error} does not downgrade a background result to the group feed`, async t => {
    const f = await fixture(t, { requestTimeoutMs: 10, replyResult: () => {
      if (error === 'rejected') return { code: 230011 };
      if (error === 'missing acknowledgement') return { code: 0 };
      if (error === 'timeout') return new Promise(() => {});
      throw new Error('connection lost after acceptance');
    } });
    [start(), stepStart(), notice(), answer('topic only'), end()].forEach(event => f.emit(event));
    await f.drain();
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].data.reply_in_thread, true);
    assert.equal(f.creates.length, 0);
  });
}

test('a late injected completion cannot start delivery when first-step events were missed', async t => {
  const f = await fixture(t);
  [start(), stepStart(100, 2), notice(), answer('not an idle wakeup'), end()].forEach(event => f.emit(event));
  await f.drain();
  assert.equal(f.replies.length, 0);
});

test('a background result in a topic with no valid anchor is not sent to the main feed', async t => {
  const f = await fixture(t, { keys: [[TOPIC, 'chat-1', null]] });
  [start(), stepStart(), notice(), answer('topic only'), end()].forEach(event => f.emit(event));
  await f.drain();
  assert.equal(f.replies.length, 0);
  assert.equal(f.creates.length, 0);
});

test('a goal round opened outside the IM shows its progress and result in the bound conversation', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  assert.equal(f.replies.length, 1, 'the round opens a card in the conversation');
  const opening = f.replies[0];
  assert.equal(opening.path.message_id, 'om-topic-1', 'the card replies to the conversation anchor');
  assert.match(opening.data.content, /目标自动续跑（第 1 轮）/);
  assert.doesNotMatch(opening.data.content, /goal_round/);
  assert.doesNotMatch(opening.data.content, /Objective:/);

  f.emit(tool());
  await f.drain();
  f.emit(answer('本轮完成：PvE 战斗改为逐回合结算。'));
  await f.drain();
  f.emit(end());
  await f.drain();

  const card = f.cardFor('reply-1');
  assert.match(card, /bash/);
  assert.match(card, /目标自动续跑（第 1 轮）/);
  assert.match(card, /PvE 战斗改为逐回合结算/);
  assert.match(card, /已完成/);
  assert.doesNotMatch(card, /goal_round/);
});

test('each continuation round starts a new card and delivers its own result', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();
  f.emit(answer('第一轮结果', 4));
  await f.drain();
  f.emit(end(4));
  await f.drain();

  f.emit(start(5, 200));
  f.emit(goal(2, 205));
  await f.drain();
  f.emit(answer('第二轮结果', 5));
  await f.drain();
  f.emit(end(5, 208));
  await f.drain();

  assert.equal(f.replies.length, 2);
  assert.match(f.replies[0].data.content, /第 1 轮/);
  assert.match(f.replies[1].data.content, /第 2 轮/);
  assert.match(f.cardFor('reply-2'), /第二轮结果/);
});

test('a lost turn/end does not block the next round and closes the stale card', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();
  f.emit(tool(4));
  await f.drain();
  f.emit(answer('第一轮结果', 4));
  await f.drain();
  // The connection drops here: turn/end for turn 4 never arrives.

  f.emit(start(5, 200));
  f.emit(goal(2, 205));
  await f.drain();
  f.emit(answer('第二轮结果', 5));
  await f.drain();
  f.emit(end(5, 208));
  await f.drain();

  assert.equal(f.replies.length, 2, 'the next round gets its own card');
  assert.match(f.replies[1].data.content, /第 2 轮/);
  assert.match(f.cardFor('reply-1'), /已完成/, 'the orphaned round is sealed, not left open');
  assert.match(f.cardFor('reply-2'), /第二轮结果/);
});

test('a synced DM does not suppress the group topic bound to the same session', async t => {
  const f = await fixture(t, { resolver: async () => [syncedTarget] });

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  assert.equal(f.replies.length, 1, 'the topic still gets its own card');
  assert.equal(f.creates.length, 1, 'the synced DM still gets its mirror card');
  assert.equal(f.creates[0].params?.receive_id_type, 'open_id');
  assert.match(f.replies[0].data.content, /目标自动续跑（第 1 轮）/);
});

test('the synced DM itself is not rendered twice', async t => {
  const f = await fixture(t, {
    resolver: async () => [syncedTarget],
    keys: [[DM, 'ou_owner', 'om-dm-1']],
  });

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  assert.equal(f.replies.length, 0, 'the mirror owns the direct chat');
  assert.equal(f.creates.length, 1, 'only the mirror card exists');
  assert.match(f.creates[0].data.content, /目标自动续跑（第 1 轮）/);
  assert.doesNotMatch(f.creates[0].data.content, /goal_round/);
});

test('rebinding the conversation stops the old round from writing into it', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();
  f.emit(answer('旧会话半截答案', 4));
  await f.drain();

  f.bind(TOPIC, OTHER_SESSION);
  f.emit(answer('旧会话不该出现的结论', 4, 105));
  await f.drain();
  f.emit(end(4, 106));
  await f.drain();

  const card = f.cardFor('reply-1');
  assert.doesNotMatch(card, /旧会话不该出现的结论/);
  assert.match(card, /已完成/, 'the round is closed instead of staying open');
});

const OTHER_TOPIC = 'group:chat-2:thread:thread-2';

test('a goal in one bound conversation does not seal another session\'s running card', async t => {
  const f = await fixture(t, {
    keys: [
      [TOPIC, 'chat-1', 'om-topic-1', SESSION],
      [OTHER_TOPIC, 'chat-2', 'om-topic-2', OTHER_SESSION],
    ],
  });

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();
  f.emit(tool(4, 102));
  await f.drain();

  // Session B starts its own goal while A is still running.
  f.emit(start(4, 299), OTHER_SESSION);
  f.emit(goal(1, 300), OTHER_SESSION);
  await f.drain();

  assert.equal(f.replies.length, 2, 'both conversations open their own card');
  assert.equal(f.replies[0].path.message_id, 'om-topic-1');
  assert.equal(f.replies[1].path.message_id, 'om-topic-2');
  assert.match(f.cardFor('reply-1'), /bash/);
  assert.doesNotMatch(f.cardFor('reply-1'), /已完成/, 'A must stay open while its turn runs');

  f.emit(answer('会话 A 的最终结论', 4, 104));
  await f.drain();
  f.emit(end(4, 105));
  await f.drain();

  assert.match(f.cardFor('reply-1'), /bash/);
  assert.match(f.cardFor('reply-1'), /会话 A 的最终结论/);
  assert.match(f.cardFor('reply-1'), /已完成/);

  f.emit(answer('会话 B 的最终结论', 4, 303), OTHER_SESSION);
  await f.drain();
  f.emit(end(4, 304), OTHER_SESSION);
  await f.drain();

  assert.match(f.cardFor('reply-2'), /会话 B 的最终结论/);
  assert.match(f.cardFor('reply-2'), /已完成/);
  assert.match(f.cardFor('reply-1'), /会话 A 的最终结论/, 'A keeps its result');
});

test('a goal in a session with no Feishu conversation leaves bound cards alone', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();
  f.emit(tool(4, 102));
  await f.drain();

  // A plain `dsh web` session starts a goal; it has no conversation here.
  f.emit(start(9, 499), 'web-only-session');
  f.emit(goal(1, 500), 'web-only-session');
  await f.drain();

  assert.equal(f.replies.length, 1, 'the unbound session opens nothing');
  assert.doesNotMatch(f.cardFor('reply-1'), /已完成/);

  f.emit(answer('飞书会话的结果', 4, 104));
  await f.drain();
  f.emit(end(4, 105));
  await f.drain();

  assert.match(f.cardFor('reply-1'), /bash/);
  assert.match(f.cardFor('reply-1'), /飞书会话的结果/);
  assert.match(f.cardFor('reply-1'), /已完成/);
});

test('a local image in the round answer is rendered as text so the seal completes', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  f.emit(answer('结果如下：\n![标题画面](/tmp/host_13.png)\n已推送 commit。'));
  await f.drain();
  f.emit(end());
  await f.drain();

  const card = f.cardFor('reply-1');
  assert.match(card, /标题画面/, 'the caption survives');
  assert.doesNotMatch(card, /!\[/, 'the image syntax never reaches the card');
  assert.match(card, /已完成/);
  assert.equal(f.replies.filter(reply => reply.data.msg_type !== 'interactive').length, 0,
    'the answer is delivered in the card, not as a second message');
});

test('a bare relative image path is degraded too, so the round card still seals', async t => {
  const f = await fixture(t);

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  // Agents usually write screenshots relative to the project root; Feishu
  // rejects those as invalid image keys and used to break the whole card.
  f.emit(answer('面板截图如下：\n![挑战任务面板](06-log/challenge_click_r108.png)\n结束时间 12:26。'));
  await f.drain();
  f.emit(end());
  await f.drain();

  const card = f.cardFor('reply-1');
  assert.match(card, /挑战任务面板/);
  assert.doesNotMatch(card, /06-log\//, 'the relative path never reaches the card');
  assert.match(card, /已完成/);
  assert.equal(f.replies.filter(reply => reply.data.msg_type !== 'interactive').length, 0,
    'the answer is delivered in the card, not as a second message');
});

test('a card that fails to seal still delivers the round result as a reply', async t => {
  const f = await fixture(t, { failPatchWhen: 'SEALFAIL' });

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await f.drain();

  f.emit(answer('SEALFAIL 本轮结果正文'));
  await f.drain();
  f.emit(end());
  await f.drain();

  const textReplies = f.replies.filter(reply => reply.data.msg_type !== 'interactive');
  assert.equal(textReplies.length, 1, 'the result is posted once');
  assert.match(textReplies[0].data.content, /SEALFAIL 本轮结果正文/);
  assert.equal(textReplies[0].path?.message_id, 'om-topic-1', 'the reply anchors to the conversation');
});

test('a goal round still opens its card while the previous IM turn is delivering', async t => {
  // The harness opens the next goal round in the same tick as `turn/end`,
  // while the previous IM ask is still posting its answer. The round used to
  // be dropped there because ownership was read from `#imTurnKeys`.
  const f = await fixture(t, {
    keys: [[DM, 'oc_dm', 'om-dm-1']],
    delay: ms => new Promise(resolve => { setTimeout(resolve, ms); }),
  });
  let deliver;
  f.harness.ask = () => new Promise(resolve => { deliver = resolve; });

  const accepted = f.bridge.accept({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'im-turn-1',
      message_type: 'text',
      chat_type: 'p2p',
      chat_id: 'oc_dm',
      content: JSON.stringify({ text: '创建一个目标' }),
    },
  });
  await flush();

  f.emit(start(4, 99));
  f.emit(goal(1, 100));
  await new Promise(resolve => { setTimeout(resolve, 30); });
  deliver('目标已创建，开始第 1 轮。');
  await accepted;
  await new Promise(resolve => { setTimeout(resolve, 200); });

  const roundCards = f.replies.filter(reply => reply.data.content.includes('目标自动续跑'));
  assert.equal(roundCards.length, 1, 'the round opens its own card once the ask is done');
  assert.match(roundCards[0].data.content, /第 1 轮/);
});

for (const interruption of ['rebind', 'abort']) {
  test(`a goal handover does not open a card after ${interruption} while waiting`, async t => {
    let releaseDelay;
    let enteredDelay;
    const waiting = new Promise(resolve => { enteredDelay = resolve; });
    const f = await fixture(t, {
      keys: [[DM, 'oc_dm', 'om-dm-1']],
      delay: ms => {
        if (ms !== 50) return Promise.resolve();
        enteredDelay();
        return new Promise(resolve => { releaseDelay = resolve; });
      },
    });
    let deliver;
    let enteredAsk;
    const asking = new Promise(resolve => { enteredAsk = resolve; });
    f.harness.ask = () => {
      enteredAsk();
      return new Promise(resolve => { deliver = resolve; });
    };
    const accepted = f.bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: `im-handover-${interruption}`, message_type: 'text',
        chat_type: 'p2p', chat_id: 'oc_dm',
        content: JSON.stringify({ text: '创建一个目标' }),
      },
    });
    await asking;
    f.emit(start(4, 99));
    f.emit(goal(1, 100));
    await waiting;
    if (interruption === 'rebind') f.bind(DM, OTHER_SESSION);
    else f.abort();
    deliver('原会话回答');
    await accepted;
    releaseDelay();
    await f.drain();
    assert.equal(f.replies.filter(reply => reply.data.content.includes('目标自动续跑')).length, 0);
  });
}
