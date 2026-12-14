import { randomBytes } from 'node:crypto';
import { t } from '../shared/i18n.mjs';
import { toolArguments } from '../shared/harness-approval.mjs';

/** QQ rejects a markdown body past this length; the plain-text approval takes over. */
export const QQ_APPROVAL_CARD_MAX_CHARS = 2_400;

// QQ posts a button's data as a chat message. Keep the Harness id private and
// bind each press to the presentation that produced it, even after FIFO promotion.
export function parseQqApprovalReply(text) {
  const match = /^\/approval ([a-f0-9]{24}) (同意|拒绝)$/u.exec(text);
  return match ? { cardToken: match[1], text: match[2] } : null;
}

const MARKDOWN_SPECIALS = /[\\`*_{}\[\]()<>#|!]/gu;
const escapeMarkdown = (value) => value.replace(MARKDOWN_SPECIALS, '\\$&');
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
  const operation = toolArguments(pending?.toolCall, { compact: true });
  if (operation) lines.push(t('调用参数：{args}', { args: operation }));
  const reason = printable(payload.reason);
  if (reason) lines.push(t('调用原因：{reason}', { reason }));
  return lines.filter((line) => line !== undefined).join('\n');
}

/** The two-button keyboard for one presentation. */
export function qqApprovalKeyboard(token) {
  const button = (id, label, data, style) => ({
    id,
    render_data: { label: t(label), visited_label: t('已选择'), style },
    action: {
      type: 2,
      permission: { type: 2 },
      data: `/approval ${token} ${data}`,
      enter: true,
      unsupport_tips: t('请直接回复「同意」或「拒绝」。'),
    },
  });
  return {
    content: {
      rows: [{
        buttons: [
          button('approve', '✅ 同意', '同意', 1),
          button('reject', '❌ 拒绝', '拒绝', 0),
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
        const token = randomBytes(12).toString('hex');
        await bot.send({ target, msgType: 2, markdown: { content: body }, keyboard: qqApprovalKeyboard(token) });
        pending.cardToken = token;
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
