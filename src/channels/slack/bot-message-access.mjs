// Shared by the Host, the settings UI, and tests; keep this module browser-compatible.
//
// Slack drops every bot/app message by default. A bot can opt in per channel by
// listing both the group channel and the sender identity: the two lists are an
// AND, so whitelisting a channel never admits an arbitrary bot.
// Admission never implies a trigger: an admitted sender still has to mention
// the bot unless it is listed again in the explicit no-mention whitelist.
export const SLACK_BOT_MESSAGE_ACCESS_ENDPOINT = 'bot.bot-message-access.set';
export const SLACK_BOT_MESSAGE_ACCESS_LIMIT = 100;
export const SLACK_BOT_MESSAGE_ID_MAX_LENGTH = 128;

const ACCESS_KEYS = Object.freeze(['channels', 'senders']);
const OPTIONAL_KEYS = Object.freeze(['unmentionedSenders']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export const EMPTY_SLACK_BOT_MESSAGE_ACCESS = Object.freeze({
  channels: Object.freeze([]),
  senders: Object.freeze([]),
  unmentionedSenders: Object.freeze([]),
});

function invalid(message) {
  const error = new TypeError(message);
  error.code = 'slack-bot-message-access-invalid';
  return error;
}

function normalizeIds(value, label) {
  if (!Array.isArray(value)) throw invalid(`${label}必须是字符串数组。`);
  if (value.length > SLACK_BOT_MESSAGE_ACCESS_LIMIT) {
    throw invalid(`${label}最多包含 ${SLACK_BOT_MESSAGE_ACCESS_LIMIT} 个 ID。`);
  }
  const ids = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw invalid(`${label}必须是字符串数组。`);
    const id = entry.trim();
    if (!id || id.length > SLACK_BOT_MESSAGE_ID_MAX_LENGTH || !ID_PATTERN.test(id)) {
      throw invalid(`${label}包含无效的 Slack ID。`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return Object.freeze(ids);
}

/** Validate one canonical Slack bot-message whitelist; missing values mean off. */
export function normalizeSlackBotMessageAccess(value) {
  if (value === undefined || value === null) return EMPTY_SLACK_BOT_MESSAGE_ACCESS;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('机器人消息访问设置必须是对象。');
  }
  const keys = Reflect.ownKeys(value);
  const allowedKeys = new Set([...ACCESS_KEYS, ...OPTIONAL_KEYS]);
  if (!ACCESS_KEYS.every((key) => Object.hasOwn(value, key))
    || keys.some((key) => !allowedKeys.has(key))) {
    throw invalid('机器人消息访问设置必须同时包含频道白名单和机器人白名单。');
  }
  const senders = normalizeIds(value.senders, '机器人白名单');
  const unmentionedSenders = normalizeIds(value.unmentionedSenders ?? [], '免 @ 白名单');
  // A no-mention sender that is not admitted cannot trigger anything, so the
  // subset rule is enforced instead of silently keeping dead configuration.
  if (unmentionedSenders.some((id) => !senders.includes(id))) {
    throw invalid('免 @ 白名单必须包含在机器人白名单内。');
  }
  return Object.freeze({
    channels: normalizeIds(value.channels, '频道白名单'),
    senders,
    unmentionedSenders,
  });
}

/** Config reads fail closed, so a damaged whitelist never admits extra senders. */
export function safeNormalizeSlackBotMessageAccess(value) {
  try {
    return normalizeSlackBotMessageAccess(value);
  } catch {
    return EMPTY_SLACK_BOT_MESSAGE_ACCESS;
  }
}

/** Both lists must match: channel admission alone never admits every bot. */
export function allowsSlackBotMessage(access, {
  channelId,
  botId,
  appId,
  userId,
} = {}) {
  if (!access || typeof access !== 'object') return false;
  const channel = typeof channelId === 'string' ? channelId : '';
  if (!channel || !Array.isArray(access.channels) || !access.channels.includes(channel)) {
    return false;
  }
  const senders = Array.isArray(access.senders) ? access.senders : [];
  return [botId, appId, userId]
    .some((id) => typeof id === 'string' && id !== '' && senders.includes(id));
}

/** Only senders listed in the explicit no-mention whitelist skip the mention. */
export function slackBotMessageSkipsMention(access, { botId, appId, userId } = {}) {
  if (!access || !Array.isArray(access.unmentionedSenders)) return false;
  return [botId, appId, userId]
    .some((id) => typeof id === 'string' && id !== '' && access.unmentionedSenders.includes(id));
}
