import { t } from './i18n.mjs';

export function splitMessageText(value, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return [];
  const chunks = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.55)) cut = remaining.lastIndexOf(' ', limit);
    if (cut < Math.floor(limit * 0.55)) cut = limit;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function createEditableMessageStream({
  initialText = t('正在处理…'),
  limit,
  updateIntervalMs = 800,
  create,
  edit,
  sendRemainder,
  messageIdForResult = () => null,
  // Channels whose markdown needs structure-aware cutting (fenced code and
  // tables) pass a chunker such as `chunkMarkdownText`; plain channels keep the
  // newline/space splitter.
  split = splitMessageText,
  logger = console,
}) {
  let messageId;
  const providerMessageIds = [];
  let pending = null;
  let timer = null;
  let inFlight = null;
  let closed = false;
  let lastSent = initialText;
  let needsMessage = true;

  const clearPending = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
  };

  const writeFirst = async (text) => {
    if (needsMessage) {
      messageId = await create(text);
      if ((typeof messageId === 'string' && messageId.trim()) || Number.isSafeInteger(messageId)) {
        providerMessageIds.push(String(messageId));
      }
      needsMessage = false;
    } else if (text !== lastSent) {
      await edit(messageId, text);
    }
    lastSent = text;
  };

  const schedule = () => {
    if (closed || timer !== null || inFlight || !pending) return;
    timer = setTimeout(() => {
      timer = null;
      const text = pending;
      pending = null;
      const next = split(text, limit)[0] ?? initialText;
      inFlight = writeFirst(next)
        .catch((error) => logger.warn?.('[dsh-im] streamed message update failed:', error))
        .finally(() => {
          inFlight = null;
          schedule();
        });
    }, updateIntervalMs);
    timer?.unref?.();
  };

  return {
    get messageId() {
      return messageId;
    },
    get providerMessageIds() {
      return [...providerMessageIds];
    },
    async start() {
      await writeFirst(initialText);
      return this;
    },
    update(text) {
      if (closed || typeof text !== 'string' || !text.trim()) return;
      pending = text;
      schedule();
    },
    // Retire the old preview before the channel posts an interaction. Create
    // the next message lazily so it cannot land above a follow-up question.
    async rotate(marker) {
      if (closed) return;
      clearPending();
      await inFlight;
      if (closed || needsMessage) return;
      const previous = messageId;
      messageId = undefined;
      needsMessage = true;
      try {
        await edit(previous, marker);
      } catch (error) {
        // Even a deleted preview must not prevent the question from arriving.
        logger.warn?.('[dsh-im] could not retire the previous stream preview:', error);
      }
    },
    async finish(text) {
      if (closed) throw new Error('Message stream is already closed');
      closed = true;
      clearPending();
      await inFlight?.catch(() => undefined);
      const chunks = split(text, limit);
      await writeFirst(chunks[0] ?? t('处理完成。'));
      for (const chunk of chunks.slice(1)) {
        const result = await sendRemainder(chunk);
        const id = messageIdForResult(result);
        if ((typeof id === 'string' && id.trim()) || Number.isSafeInteger(id)) {
          providerMessageIds.push(String(id));
        }
      }
    },
    cancel() {
      closed = true;
      clearPending();
    },
  };
}
