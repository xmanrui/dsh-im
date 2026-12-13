import { t } from './i18n.mjs';

// Match the tool protocol in assistant prose, including incomplete opening
// tags. Do not wait for a closing tag: previews can already reach the chat.
const TOOL_MARKUP = /<\/?(?:antml:|(?:run_code|function_calls|invoke|parameter|tool_calls?)(?=[\s/>]|$))|\bantml:(?:function_calls|invoke|parameter)\b/iu;
const QUOTED_TAG = /`<\/?(?:run_code|function_calls|invoke|parameter|tool_calls?)>`/giu;
let nextWarningAt = 0;

export function guardAssistantText(text) {
  if (typeof text !== 'string' || !TOOL_MARKUP.test(text)) return text;
  // A literal tag name in inline code is useful when explaining a tool.
  if (!TOOL_MARKUP.test(text.replace(QUOTED_TAG, ''))) return text;
  if (process.env.DSH_IM_OUTGOING_TOOL_CALL_GUARD === '0') return text;

  // The same snapshot can be checked for every delta and by several mirrors.
  // Never include the body, matching snippet or arguments in diagnostics.
  const now = Date.now();
  if (now >= nextWarningAt) {
    nextWarningAt = now + 30_000;
    console.warn('[dsh-im] withheld assistant text containing raw tool-call markup');
  }
  return t('回复中含有工具调用原文，已隐藏。请在 DSH 中查看本轮记录。');
}
