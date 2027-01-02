import { createIntermediateProgress, formatProgress } from './intermediate-progress.mjs';
import { chunkMarkdownText } from './markdown-chunks.mjs';

// Scoped to one accepted IM ask. Its callback captures the original chat, not
// any of the other recipients that may be mirroring the same Session.
export async function imIntermediateProgress({ store, send, bound, signal, stopped }) {
  if (!store || typeof send !== 'function') return null;
  let settings;
  let started = false;
  let managed = false;
  let closed = false;
  let ending = false;
  let retry = [];
  let generation = 0;
  let tail = Promise.resolve();
  const progress = createIntermediateProgress({ onTick() {
    if (ending) return;
    const version = generation;
    tail = tail.then(async () => {
      if (closed || ending || version !== generation || stopped()) return;
      if (!await bound()) return close();
      if (closed || ending || version !== generation || stopped() || (!progress.pending && !retry.length)) return;
      const batch = [...retry, ...progress.take()];
      retry = [];
      const chunks = chunkMarkdownText(formatProgress(batch), 1800);
      for (const [index, chunk] of chunks.entries()) {
        if (closed || version !== generation || stopped()) return;
        try {
          const result = await send(chunk);
          if (result?.sent === false) throw new Error('Undelivered progress');
        } catch (error) {
          // Don't repeat a chunk with an uncertain receipt, or one already sent.
          if (!closed && version === generation) {
            const next = index + Number(error?.code === 'send-result-unknown');
            retry = next === 0 ? batch : chunks.slice(next);
          }
          return;
        }
      }
    }).catch(close);
  } });
  function configure(value) {
    settings = value;
    if (!started || closed) return;
    if (settings?.deliverIntermediateProgress) managed = true;
    else { generation++; retry = []; }
    progress.configure(settings);
  }
  const unsubscribe = store.subscribe(configure);
  function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    signal?.removeEventListener('abort', close);
    progress.close();
    retry = [];
  }
  signal?.addEventListener('abort', close, { once: true });
  try {
    const initial = await store.get();
    settings ??= initial;
  } catch { close(); return null; }
  if (signal?.aborted) close();
  return {
    get managed() { return managed; },
    end() { ending = true; },
    observe(event) {
      if (closed) return;
      if (!started) { started = true; configure(settings); }
      if (settings?.deliverIntermediateProgress) progress.observe(event);
    },
    async finish(answer) {
      ending = true;
      await tail;
      if (!closed && !stopped() && (retry.length || progress.pending)) {
        try {
          if (await bound() && !closed && !stopped()) return formatProgress([...retry, ...progress.take()], answer);
        } catch { /* A disappearing binding must not swallow the answer. */ }
      }
      return answer;
    },
    close,
  };
}
