import { guardAssistantText } from './assistant-text-guard.mjs';

function assistantText(event) {
  if (event?.type !== 'assistant/message'
    || !Number.isSafeInteger(event.data?.turn)
    || event.data.turn < 0
    || !Array.isArray(event.data?.message?.content)) return null;
  const text = event.data.message.content
    .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : []))
    .join('\n')
    .trim();
  return text ? { turn: event.data.turn, time: event.time, text } : null;
}

function completedAssistantTurns(events) {
  const starts = new Map();
  const assistants = new Map();
  const completed = [];
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event?.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      starts.set(event.data.turn, event.time);
    }
    const assistant = assistantText(event);
    if (assistant) assistants.set(assistant.turn, assistant);
    if (event?.type !== 'turn/end' || !Number.isSafeInteger(event.data?.turn)) continue;
    const final = assistants.get(event.data.turn);
    assistants.delete(event.data.turn);
    if ((event.data?.reason?.kind ?? event.data?.reason) !== 'completed' || !final) continue;
    completed.push({
      ...final,
      startedAt: starts.get(event.data.turn),
      completedAt: event.time,
    });
  }
  return completed;
}

function matchingAssistantText(events, quotedAt, toleranceMs) {
  const candidates = completedAssistantTurns(events).filter((entry) => {
    if (Number.isFinite(entry.time) && Math.abs(entry.time - quotedAt) <= toleranceMs) {
      return true;
    }
    return Number.isFinite(entry.startedAt) && Number.isFinite(entry.completedAt)
      && quotedAt >= entry.startedAt - toleranceMs
      && quotedAt <= entry.completedAt + toleranceMs;
  });
  return candidates.length === 1 ? guardAssistantText(candidates[0].text) : null;
}

/**
 * Recover one completed assistant answer near a provider message timestamp.
 *
 * @param {object} options Recovery inputs.
 * @param {{readHistory: Function}} options.session Bound Harness Session handle.
 * @param {number} options.quotedAt Provider message timestamp in milliseconds.
 * @param {AbortSignal} [options.signal] Caller cancellation signal.
 * @param {number} [options.pageSize=100] History events requested per page.
 * @param {number} [options.maxPages=3] Maximum history pages to inspect.
 * @param {number} [options.timeoutMs=5000] Total history read deadline.
 * @param {number} [options.toleranceMs=15000] Provider/session clock tolerance.
 * @returns {Promise<string|null>} The unique matching answer, or null.
 */
export async function recoverAssistantTextByTimestamp({
  session,
  quotedAt,
  signal: callerSignal,
  pageSize = 100,
  maxPages = 3,
  timeoutMs = 5_000,
  toleranceMs = 15_000,
} = {}) {
  if (typeof session?.readHistory !== 'function' || !Number.isFinite(quotedAt)) return null;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const deadline = Date.now() + timeoutMs;
  const events = new Map();
  let beforeSeq;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    signal.throwIfAborted();
    const page = await session.readHistory({
      maxMessages: pageSize,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      timeoutMs: Math.max(1, deadline - Date.now()),
      signal,
    });
    if (!page || !Array.isArray(page.events) || typeof page.hasMore !== 'boolean') return null;
    let oldestSeq = beforeSeq ?? Infinity;
    let oldestTime = Infinity;
    for (const entry of page.events) {
      const event = entry?.event;
      if (!event || !Number.isSafeInteger(event.seq) || event.seq < 0) continue;
      events.set(event.seq, event);
      oldestSeq = Math.min(oldestSeq, event.seq);
      if (Number.isFinite(event.time)) oldestTime = Math.min(oldestTime, event.time);
    }
    const text = matchingAssistantText([...events.values()], quotedAt, toleranceMs);
    const passedTarget = oldestTime <= quotedAt - toleranceMs;
    if (text && (passedTarget || !page.hasMore)) return text;
    if (!page.hasMore || passedTarget
      || !Number.isFinite(oldestSeq) || oldestSeq === beforeSeq) break;
    beforeSeq = oldestSeq;
  }
  return null;
}

/**
 * Where the turn opened by one prompt id stands, read from the Session ledger.
 *
 * `pending` means the turn has not ended yet, which is the normal answer to a
 * button pressed mid-turn: the reply does not exist yet.
 */
function promptTurnState(events, promptRpcId, { hasEarlier = false } = {}) {
  const ordered = [...events].sort((left, right) => left.seq - right.seq);
  const submitted = ordered.find((event) => event?.type === 'user/message'
    && event.data?.source?.rpcId === promptRpcId);
  // `absent` means the prompt is not in this window: page further back.
  if (!submitted) return { status: 'absent' };
  // DSH writes `turn/start` before the user message that starts the turn, so
  // the prompt belongs to the turn already open when it was recorded. Looking
  // only at the next `turn/start` would match the next turn's answer.
  const startsBefore = ordered.filter((event) => event.seq < submitted.seq
    && event.type === 'turn/start'
    && Number.isSafeInteger(event.data?.turn));
  let start = null;
  for (let index = startsBefore.length - 1; index >= 0; index -= 1) {
    const candidate = startsBefore[index];
    const endedBefore = ordered.some((event) => event.seq < submitted.seq
      && event.type === 'turn/end'
      && event.data?.turn === candidate.data.turn);
    if (!endedBefore) {
      start = candidate;
      break;
    }
  }
  if (!start) {
    // A turn that started on an older page must not be replaced by the next
    // turn: inspect the earlier page before using the legacy order below.
    if (hasEarlier) return { status: 'earlier' };
    // Older ledgers wrote the user message before its `turn/start`.
    start = ordered.find((event) => event.seq > submitted.seq
      && event.type === 'turn/start'
      && Number.isSafeInteger(event.data?.turn)) ?? null;
  }
  if (!start) return { status: 'pending' };
  const turn = start.data.turn;
  const end = ordered.find((event) => event.seq > start.seq
    && event.type === 'turn/end'
    && event.data?.turn === turn);
  if (!end) return { status: 'pending' };
  const final = ordered.filter((event) => event.seq > start.seq
    && event.seq < end.seq
    && event.type === 'assistant/message'
    && event.data?.turn === turn
    && event.data?.interrupted !== true)
    .at(-1);
  const assistant = assistantText(final);
  const reason = end.data?.reason?.kind ?? end.data?.reason;
  if (!assistant || reason !== 'completed') return { status: 'missing' };
  return { status: 'ready', turn, text: assistant.text };
}

/**
 * Recover the answer of the turn opened by one prompt id.
 *
 * The id is the durable `promptRpcId` of the `user/message` that started the
 * turn, so a cadence button needs no timestamp guesswork and no in-memory
 * bookkeeping; it still works after a restart.
 *
 * @param {object} options Recovery inputs.
 * @param {{readHistory: Function}} options.session Bound Harness Session handle.
 * @param {string} options.promptRpcId The id the prompt was submitted under.
 * @param {AbortSignal} [options.signal] Caller cancellation signal.
 * @param {number} [options.pageSize=100] History events requested per page.
 * @param {number} [options.maxPages=3] Maximum history pages to inspect.
 * @param {number} [options.timeoutMs=5000] Total history read deadline.
 * @returns {Promise<{status: 'ready'|'pending'|'missing', turn?: number, text?: string}>}
 */
export async function recoverAssistantTextByPromptRpcId({
  session,
  promptRpcId,
  signal: callerSignal,
  pageSize = 100,
  maxPages = 3,
  timeoutMs = 5_000,
} = {}) {
  if (typeof session?.readHistory !== 'function'
    || typeof promptRpcId !== 'string' || !promptRpcId) return { status: 'missing' };
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const deadline = Date.now() + timeoutMs;
  const events = new Map();
  let beforeSeq;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    signal.throwIfAborted();
    const page = await session.readHistory({
      maxMessages: pageSize,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      timeoutMs: Math.max(1, deadline - Date.now()),
      signal,
    });
    if (!page || !Array.isArray(page.events) || typeof page.hasMore !== 'boolean') {
      return { status: 'missing' };
    }
    let oldestSeq = beforeSeq ?? Infinity;
    for (const entry of page.events) {
      const event = entry?.event;
      if (!event || !Number.isSafeInteger(event.seq) || event.seq < 0) continue;
      events.set(event.seq, event);
      oldestSeq = Math.min(oldestSeq, event.seq);
    }
    let state = promptTurnState([...events.values()], promptRpcId, { hasEarlier: page.hasMore });
    if (state.status === 'earlier') {
      if (page.hasMore && Number.isFinite(oldestSeq) && oldestSeq !== beforeSeq
        && pageIndex + 1 < maxPages) {
        beforeSeq = oldestSeq;
        continue;
      }
      state = promptTurnState([...events.values()], promptRpcId, { hasEarlier: false });
    }
    if (state.status !== 'absent') return state;
    if (!page.hasMore || !Number.isFinite(oldestSeq) || oldestSeq === beforeSeq) {
      return { status: 'missing' };
    }
    beforeSeq = oldestSeq;
  }
  return { status: 'missing' };
}
