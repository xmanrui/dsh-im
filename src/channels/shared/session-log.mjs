// Session.seq is the exclusive log end. Keep each synchronous snapshot small:
// some Hosts decompress and freeze every event in the requested range.
const PAGE_SIZE = 256;

export function* sessionEventPages(session, { from = 0, reverse = false } = {}) {
  const snapshot = typeof session?.snapshotEvents === 'function';
  const end = session?.seq;
  if (!snapshot || !Number.isSafeInteger(end)) {
    // Older Hosts expose an array or a snapshot-only API with no cursor.
    const events = snapshot ? session.snapshotEvents(0, PAGE_SIZE) : session?.events;
    if (Array.isArray(events)) yield events;
    return;
  }
  if (!Number.isSafeInteger(from) || from < 0) return;
  if (reverse) {
    for (let to = end; to > from; to -= PAGE_SIZE) {
      yield session.snapshotEvents(Math.max(from, to - PAGE_SIZE), to);
    }
  } else {
    for (let start = from; start < end; start += PAGE_SIZE) {
      yield session.snapshotEvents(start, Math.min(start + PAGE_SIZE, end));
    }
  }
}

// Walk only to the last turn boundary. A fixed tail alone loses the prompt
// and control rights on long turns. Callers can discard unrelated output.
export function* latestTurnEvents(session, from = 0) {
  from = Math.max(from, session?.inheritedEventCount ?? 0);
  for (const page of sessionEventPages(session, { from, reverse: true })) {
    if (!page.length) return;
    for (let i = page.length - 1; i >= 0; i--) {
      const event = page[i];
      if (!event) continue;
      if (event.seq < from) return;
      yield event;
      if (event.type === 'turn/start' || event.type === 'turn/end') return;
    }
  }
}

// Group checks and file registration can run on every step. Once a boundary
// is known, only events appended since the previous check can change it.
const boundaries = new WeakMap();

export function activeSessionTurn(session) {
  const seq = session?.seq;
  const cacheable = Number.isSafeInteger(seq) && typeof session.snapshotEvents === 'function';
  const cached = cacheable ? boundaries.get(session) : null;
  const previous = cached && cached.seq <= seq ? cached : null;
  let turn = previous?.turn ?? null;
  for (const event of latestTurnEvents(session, previous?.seq)) {
    if (event.type === 'turn/start') {
      const value = event.data?.turn;
      turn = Number.isSafeInteger(value) && value >= 0 ? value : null;
    } else if (event.type === 'turn/end') {
      turn = null;
    }
  }
  if (cacheable) boundaries.set(session, { seq, turn });
  return turn;
}
