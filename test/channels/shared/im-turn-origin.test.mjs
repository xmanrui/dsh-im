import assert from 'node:assert/strict';
import test from 'node:test';

import { ImTurnOrigins } from '../../../src/channels/shared/im-turn-origin.mjs';

const start = turn => ({ type: 'turn/start', data: { turn } });
const input = (source, text = '') => ({
  type: 'user/message', surfaceOp: 'append', data: { source, content: [{ type: 'text', text }] },
});
const user = input({ kind: 'user', rpcId: 'rpc' });
const call = (callId, turn = 1) => ({ type: 'tool/call', data: { turn, callId } });
const registered = (callId, jobId) => ({ type: 'job/registered', data: { jobId, toolCall: { callId } } });
const notice = text => input({ kind: 'tool-jobs', form: 'notice' }, text);

test('only the registered call and a matching Host notice can recover an IM route', () => {
  const tracker = new ImTurnOrigins();
  const origin = { route: { owner: Symbol(), key: 'group:chat' } };
  const see = (event, owner) => tracker.observe('session', event, owner);
  see(start(1));
  see(user, origin);
  see(user, { route: null }); // steer
  see(call('stale', 9));
  see(registered('stale', 'stale'));
  see(registered('unseen', 'missing'));
  see(call('tool'));
  see(registered('tool', 'real'));
  see(registered('tool', 'reused'));
  see({ type: 'turn/end', data: { turn: 1 } });
  let turn = 1;
  for (const message of [
    input({ kind: 'user' }, 'background job real finished'),
    input({ kind: 'tool-jobs', form: 'snapshot' }, 'background job real finished'),
    notice('output: background job real finished'),
    ...['stale', 'missing', 'reused', 'real-other'].map(id => notice('background job ' + id + ' finished')),
  ]) {
    see(start(++turn));
    assert.equal(see(message), null);
  }
  see(start(++turn));
  assert.equal(see(notice('background job real finished')), origin);
});

test('a job submitted after two distinct IM inputs in one turn cannot pick the first topic', () => {
  const tracker = new ImTurnOrigins();
  const owner = Symbol();
  tracker.observe('s', start(1));
  for (const key of ['group:chat', 'p2p:user']) tracker.observe('s', user, { route: { owner, key } });
  tracker.observe('s', call('tool'));
  tracker.observe('s', registered('tool', 'shared'));
  tracker.observe('s', start(2));
  const result = tracker.observe('s', notice('background job shared finished'));
  assert.equal(result?.mixed, true);
  assert.equal(result.route, undefined);
});
