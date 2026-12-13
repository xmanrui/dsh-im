import assert from 'node:assert/strict';
import test from 'node:test';
import { guardAssistantText } from '../src/channels/shared/assistant-text-guard.mjs';
import { extractCompletedTurnAnswer } from '../src/channels/shared/deferred-delivery.mjs';
import { recoverAssistantTextByTimestamp } from '../src/channels/shared/session-reply-recovery.mjs';

test('withholds incomplete, repeated and namespaced tool payloads without logging them', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  for (const markup of [
    '<run_code>private-data</run_code></run_code>',
    'prefix <RUN_CODE>private-data',
    '<parameter name="code">private-data</parameter>',
    '<function_calls><invoke name="private-data">',
    '<antml:invoke name="private-data">',
    'antml:parameter name="private-data"',
    'private-data</run_code>',
    '<invoke name="private-data"',
    '```xml\n<run_code>private-data</run_code>\n```',
  ]) {
    const result = guardAssistantText(markup);
    assert.match(result, /已隐藏/);
    assert.doesNotMatch(result, /private-data/);
  }
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /private-data/);
});

test('ordinary Markdown, code examples and literal tool names remain intact', () => {
  for (const text of [
    '这里的 `<run_code>` 是标签名，调用方式见文档。', 'run_code 和 invoke',
    '<div>hello</div> <parameterized /> <invokeLater> <run_code_example>',
    '```js\nif (value < parameter && count > 0) return tools.read(input);\n```',
    '1 < 2 && 3 > 1', '**正常回答**\n\n[文档](https://example.org)', '', undefined,
  ]) assert.equal(guardAssistantText(text), text);
});

test('debug bypass requires explicit opt-out and is reversible', (t) => {
  const key = 'DSH_IM_OUTGOING_TOOL_CALL_GUARD';
  const before = process.env[key];
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
  const raw = '<run_code>example</run_code>';
  process.env[key] = '0';
  assert.equal(guardAssistantText(raw), raw);
  process.env[key] = '1';
  assert.notEqual(guardAssistantText(raw), raw);
});

test('deferred replies and recovered quotes guard durable text without modifying history', async () => {
  const raw = '<run_code>private-data</run_code>';
  const events = [
    { type: 'assistant/message', time: 123, seq: 5, data: {
      turn: 1, message: { content: [{ type: 'text', text: raw }] },
    } },
    { type: 'turn/end', time: 125, seq: 6, data: { turn: 1, reason: 'completed' } },
  ];
  for (const finalAnswerOnly of [true, false]) {
    const result = extractCompletedTurnAnswer(events, { turn: 1, finalAnswerOnly });
    assert.equal(result.found, true);
    assert.match(result.text, /已隐藏/);
  }
  const session = { readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }) };
  assert.match(await recoverAssistantTextByTimestamp({ session, quotedAt: 123 }), /已隐藏/);
  assert.equal(events[0].data.message.content[0].text, raw);
});
