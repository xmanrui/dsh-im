import { harnessQuestionText } from '../shared/harness-question.mjs';
import { t } from '../shared/i18n.mjs';
import { TextHarnessBridge, createTextBridgeStatus } from '../shared/text-harness-bridge.mjs';

/**
 * Tuitui runs over one SDK WebSocket subscription, so the connection label is
 * the transport, not a platform-specific name.
 */
export const TUITUI_DESCRIPTOR = Object.freeze({
  key: 'tuitui',
  get label() { return t('推推'); },
  // Translated by the shared controller through `t()`, like Discord's label.
  connectionLabel: ' WebSocket 长连接',
  // A finished turn leaves no reaction behind: Tuitui keeps the emoji attached
  // to the message and offers no way to make it silent.
  reactions: Object.freeze({ processing: '👀', success: null, error: '❌' }),
});

/** One card row per option; beyond this the card stops being scannable. */
const MAX_CARD_OPTIONS = 8;

/**
 * Encode a press into the action `value` the SDK echoes back in the
 * `interactive_action` event. JSON keeps the payload legible in server logs and
 * leaves room for the nonce that stops a stale card from answering a later
 * question.
 */
function cardActionValue(nonce, questionIndex, optionIndex) {
  return { kind: 'q', nonce, questionIndex, optionIndex };
}

/** Parse a press produced by {@link cardActionValue}; null for foreign payloads. */
export function parseTuituiCardCallback(data) {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.kind !== 'q'
    || typeof value.nonce !== 'string' || !value.nonce
    || !Number.isSafeInteger(value.questionIndex)
    || !Number.isSafeInteger(value.optionIndex)) return null;
  return {
    nonce: value.nonce,
    questionIndex: value.questionIndex,
    optionIndex: value.optionIndex,
  };
}

/**
 * Interactive-card presentation for single-choice questions.
 *
 * Returns null — leaving the plain-text flow in charge — for anything a card
 * cannot express: no options, unusable labels, too many rows, multi-select.
 */
export const TUITUI_INTERACTION_CARD = Object.freeze({
  render(question, { questionIndex = 0, total = 1, requiresMention = false, nonce } = {}) {
    if (typeof nonce !== 'string' || !nonce) return null;
    const options = Array.isArray(question?.options) ? question.options : [];
    if (options.length === 0 || options.length > MAX_CARD_OPTIONS) return null;
    if (question.multiSelect === true) return null;
    if (options.some((option) => typeof option?.label !== 'string' || !option.label.trim())) {
      return null;
    }
    return {
      text: harnessQuestionText(question, questionIndex, total, {
        requiresMention,
        hasButtons: true,
      }),
      markup: {
        inline_keyboard: options.map((option, optionIndex) => [{
          text: option.label,
          callback_data: cardActionValue(nonce, questionIndex, optionIndex),
        }]),
      },
    };
  },
  parse: parseTuituiCardCallback,
});

export class TuituiHarnessBridge extends TextHarnessBridge {
  constructor(options) {
    super({
      descriptor: TUITUI_DESCRIPTOR,
      interactionCard: TUITUI_INTERACTION_CARD,
      ...options,
    });
  }
}

export { createTextBridgeStatus as createTuituiBridgeStatus };
