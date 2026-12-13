import { t } from '../shared/i18n.mjs';
import { toolArguments } from '../shared/harness-approval.mjs';

/**
 * QQ approval buttons on top of the shared HarnessApprovalQueue render hook.
 *
 * QQ keyboards carry command buttons (action.type 2): a press sends its data text
 * as if the user had typed it, with no callback round-trip. The shared queue
 * already accepts that text (harnessApprovalDecision), so a card needs no nonce
 * registry, no interaction callback and no message edit - the existing
 * claimReply path decides exactly like a typed reply would.
 *
 * Every failure (an oversized body, a refused markdown send) falls back to the
 * plain-text approval the bridge sent before this feature existed.
 */

/** QQ rejects a markdown body past this length; the plain-text approval takes over. */
export const QQ_APPROVAL_CARD_MAX_CHARS = 2_400;

/** The text a button press sends; the shared queue already maps both to a decision. */
const APPROVE_TEXT = '同意';
const REJECT_TEXT = '拒绝';

const MARKDOWN_SPECIALS = /[\\`*_{}\[\]()<>#|!]/gu;
const escapeMarkdown = (value) => value.replace(MARKDOWN_SPECIALS, '\\$&');
/**
 * One line keeps the card compact: a pretty-printed JSON argument block turns
 * a two-line approval into twenty, and QQ scrolls it off the screen. Very long
 * arguments are clipped - the full call is still visible in the Web approval.
 */
const compactArguments = (toolCall) => {
  const pretty = toolArguments(toolCall);
  if (!pretty) return '';
  const oneLine = pretty.replace(/\s*\n\s*/gu, ' ').trim();
  return oneLine.length > 400 ? `${oneLine.slice(0, 400)}...` : oneLine;
};
const printable = (value) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim()
  : '');

/**
 * The card body: which tool, with which arguments, and why the sandbox has to
 * widen. It stops there - a button card carries the decision, so a
 * reply-with-a-word prompt next to the buttons would only contradict them.
 */
export function qqApprovalCardText(pending) {
  const payload = pending?.interaction?.payload ?? {};
  const lines = [t('🔐 需要你的审批'), ''];
  const tool = printable(payload.toolName);
  if (tool) lines.push(t('调用工具：{tool}', { tool }));
  const operation = compactArguments(pending?.toolCall);
  if (operation) lines.push(t('调用参数：{args}', { args: operation }));
  const reason = printable(payload.reason);
  if (reason) lines.push(t('调用原因：{reason}', { reason }));
  return lines.filter((line) => line !== undefined).join('\n');
}

/** The two-button keyboard for one presentation. */
export function qqApprovalKeyboard() {
  const button = (id, label, data, style) => ({
    id,
    render_data: { label: t(label), visited_label: t('已选择'), style },
    action: {
      type: 2,
      permission: { type: 2 },
      data,
      enter: true,
      unsupport_tips: t('请直接回复「同意」或「拒绝」。'),
    },
  });
  return {
    content: {
      rows: [{
        buttons: [
          button('approve', '✅ 同意', APPROVE_TEXT, 1),
          button('reject', '❌ 拒绝', REJECT_TEXT, 0),
        ],
      }],
    },
  };
}

/**
 * Build the render context handed to HarnessApprovalQueue. Returns an empty
 * object when the bot cannot carry a keyboard, leaving the queue's plain-text
 * flow completely untouched.
 */
export function createQqApprovalCard({ bot, target, logger = console } = {}) {
  if (typeof bot?.send !== 'function' || typeof bot?.sendText !== 'function') return {};
  return {
    render: async (pending) => {
      const body = escapeMarkdown(qqApprovalCardText(pending));
      if (body.length > QQ_APPROVAL_CARD_MAX_CHARS) {
        logger.warn?.(
          '[dsh-im:qq] approval body exceeds the QQ card limit; using the plain-text approval:',
          `${body.length} chars`,
        );
        await bot.sendText(target, pending.text);
        return;
      }
      try {
        await bot.send({ target, msgType: 2, markdown: { content: body }, keyboard: qqApprovalKeyboard() });
        // The card owns the decision guidance now: the queue must not append its
        // type-a-decision prompt under buttons that already carry it.
        pending.interactiveCard = true;
      } catch (error) {
        // A platform that refuses the keyboard must not lose the approval.
        logger.warn?.(
          '[dsh-im:qq] could not deliver an approval card; falling back to the plain-text approval:',
          error?.message ?? error,
        );
        await bot.sendText(target, pending.text);
      }
    },
  };
}
