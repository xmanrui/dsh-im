import { guardAssistantText } from './assistant-text-guard.mjs';
import { t } from './i18n.mjs';

export function formatProgress(texts, finalText = '') {
  if (!texts.length) return finalText;
  return [`${t('【中间进展】')}\n${texts.join('\n\n')}`, finalText].filter(Boolean).join('\n\n');
}

// One instance per live turn. Never retain an event, stream or provider metadata.
// A committed text block may still be the final answer until a tool/step boundary.
export function createIntermediateProgress({ onTick }) {
  let timer;
  let minutes;
  let candidate;
  let pending = [];
  let lastSeq = -1;
  let lastStep = -1;
  let closed = false;

  function reset() {
    clearInterval(timer);
    timer = minutes = candidate = undefined;
    pending = [];
  }

  function confirm() {
    if (candidate) pending.push(candidate);
    candidate = undefined;
  }

  return {
    configure(settings) {
      if (closed) return;
      if (!settings?.deliverIntermediateProgress) return reset();
      const interval = settings.progressIntervalMinutes ?? 5;
      if (interval === minutes) return;
      clearInterval(timer);
      minutes = interval;
      timer = setInterval(onTick, minutes * 60_000);
      timer.unref?.();
    },
    observe(event) {
      if (!timer || !event || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) return;
      const { type, data, seq } = event;
      if (!data || data.interrupted || (Number.isSafeInteger(seq) && seq <= lastSeq)) return;
      if (Number.isSafeInteger(seq)) lastSeq = seq;
      const { step, message } = data;
      if (type === 'tool/call') {
        if (step === undefined || step >= lastStep) confirm();
        return;
      }
      if (!Number.isSafeInteger(step) || step <= lastStep) return;
      if (type === 'step/start') return confirm();
      if (type !== 'assistant/message' || event.surfaceOp !== 'append'
        || message?.role !== 'assistant' || !Array.isArray(message.content)
        || (message.source && message.source.kind !== 'model')) return;
      confirm();
      lastStep = step;
      const text = message.content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text).join('\n').trim();
      if (!text || /<\/?(?:think|thinking|reasoning|analysis)\b/iu.test(text)
        || guardAssistantText(text) !== text) return;
      candidate = text;
      if (message.content.some((block) => block?.type === 'tool-call')) confirm();
    },
    get pending() { return pending.length > 0; },
    take() {
      const texts = pending;
      pending = [];
      return texts;
    },
    close() {
      closed = true;
      reset();
    },
  };
}
