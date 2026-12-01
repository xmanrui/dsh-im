import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseTuituiCardCallback,
  TUITUI_DESCRIPTOR,
  TUITUI_INTERACTION_CARD,
} from '../../../src/channels/tuitui/tuitui-bridge.mjs';

const question = {
  id: 'q1',
  question: '选择部署方式',
  options: [{ label: '蓝绿' }, { label: '滚动' }, { label: '重建' }],
};

test('tuitui card renders one row per option with a nonce-tagged callback', () => {
  const card = TUITUI_INTERACTION_CARD.render(question, { questionIndex: 1, total: 2, nonce: 'n-1' });
  assert.match(card.text, /选择部署方式/);
  assert.deepEqual(card.markup.inline_keyboard, [
    [{ text: '蓝绿', callback_data: { kind: 'q', nonce: 'n-1', questionIndex: 1, optionIndex: 0 } }],
    [{ text: '滚动', callback_data: { kind: 'q', nonce: 'n-1', questionIndex: 1, optionIndex: 1 } }],
    [{ text: '重建', callback_data: { kind: 'q', nonce: 'n-1', questionIndex: 1, optionIndex: 2 } }],
  ]);
});

test('tuitui card refuses what the platform cannot express', () => {
  const render = (value, options = { nonce: 'n' }) => TUITUI_INTERACTION_CARD.render(value, options);
  assert.equal(render(question, {}), null, 'a card without a nonce is stale-unsafe');
  assert.equal(render({ ...question, options: [] }), null);
  assert.equal(render({ ...question, multiSelect: true }), null);
  assert.equal(render({ ...question, options: [{ label: '  ' }] }), null);
  assert.equal(render({ ...question, options: [{ nolabel: true }] }), null);
  assert.equal(
    render({ ...question, options: Array.from({ length: 9 }, (_, i) => ({ label: `opt-${i}` })) }),
    null,
  );
});

test('tuitui card callback accepts the JSON string the SDK delivers', () => {
  const expected = { nonce: 'n-1', questionIndex: 0, optionIndex: 2 };
  assert.deepEqual(
    parseTuituiCardCallback('{"kind":"q","nonce":"n-1","questionIndex":0,"optionIndex":2}'),
    expected,
  );
  assert.deepEqual(parseTuituiCardCallback({ kind: 'q', ...expected }), expected);
  for (const foreign of [
    null,
    'not-json',
    '[]',
    { kind: 'other', nonce: 'n', questionIndex: 0, optionIndex: 0 },
    { kind: 'q', nonce: '', questionIndex: 0, optionIndex: 0 },
    { kind: 'q', nonce: 'n', questionIndex: 0.5, optionIndex: 0 },
    { kind: 'q', nonce: 'n', questionIndex: 0 },
  ]) {
    assert.equal(parseTuituiCardCallback(foreign), null, JSON.stringify(foreign));
  }
});

test('tuitui descriptor advertises no silent success reaction', () => {
  assert.equal(TUITUI_DESCRIPTOR.key, 'tuitui');
  assert.equal(TUITUI_DESCRIPTOR.reactions.processing, '👀');
  assert.equal(TUITUI_DESCRIPTOR.reactions.success, null);
  assert.equal(TUITUI_DESCRIPTOR.reactions.error, '❌');
});
