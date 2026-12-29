// Each observer follows its own ordered event stream. Keep only opaque IM
// routes and identifiers, never prompts, tool arguments or job output.
const MAX_TRACKED = 4096;
const MIXED = Object.freeze({ mixed: true });

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
}

function mergeOrigins(first, next) {
  if (first === next) return first;
  if (first?.route && first.route.owner === next?.route?.owner
    && first.route.key === next?.route?.key) return first;
  return MIXED;
}

export function isToolJobCompletion(source) {
  return source?.kind === 'tool-jobs' && source.form === 'notice';
}

function noticeJobId(data) {
  if (typeof data.source.jobId === 'string') return data.source.jobId;
  // DSH 0.4 puts the ID in the notice header. Only a Host tool-jobs notice
  // can reference a job registered by a matching tool call in this Session.
  const first = data.content?.[0];
  return first?.type === 'text' && typeof first.text === 'string'
    ? /^background job (\S{1,256})(?:\s|$)/.exec(first.text)?.[1] : null;
}

export class ImTurnOrigins {
  #turns = new Map();
  #jobs = new Map();

  /** Return the IM input owning this event, including a separate job wakeup. */
  observe(sessionId, event, input = null) {
    const { type, data } = event;
    if (type === 'turn/start' && Number.isSafeInteger(data?.turn)) {
      remember(this.#turns, sessionId, { turn: data.turn, origin: null });
      return null;
    }
    const active = this.#turns.get(sessionId);
    if (!active || (data?.turn != null && data.turn !== active.turn)) return input;
    if (type === 'user/message' && event.surfaceOp === 'append') {
      if (input) {
        // A steer carries no new route. Two different chats in the same
        // turn cannot safely share an automatically delivered job result.
        if (!active.origin) active.origin = input;
        else if (input.route) active.origin = mergeOrigins(active.origin, input);
        active.hasInput = true;
      } else if (isToolJobCompletion(data?.source) && (!active.hasInput || active.wakeup)) {
        const jobId = noticeJobId(data);
        const origin = jobId ? this.#jobs.get(JSON.stringify([sessionId, jobId])) ?? null : null;
        active.origin = active.wakeup ? mergeOrigins(active.origin, origin) : origin;
        active.wakeup = true;
        active.hasInput = true;
      } else if (data?.source?.kind === 'user' || data?.source?.kind === 'goal') {
        active.hasInput = true;
      }
    } else if (type === 'tool/call' && (active.origin?.route || active.origin?.mixed)
      && typeof data?.callId === 'string' && data.callId) {
      remember(active.calls ??= new Map(), data.callId, active.origin);
    } else if (type === 'job/registered' && typeof data?.jobId === 'string' && data.jobId) {
      const callId = data.toolCall?.callId;
      const origin = active.calls?.get(callId);
      if (origin) {
        active.calls.delete(callId);
        remember(this.#jobs, JSON.stringify([sessionId, data.jobId]), origin);
      }
    } else if (type === 'turn/end') {
      this.#turns.delete(sessionId);
    }
    return active.origin;
  }
}
