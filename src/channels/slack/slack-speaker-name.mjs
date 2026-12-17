const SLACK_SPEAKER_NAME_LIMIT = 80;

/**
 * Keep a finite, single-line prompt label. Slack display names are untrusted
 * text: never let them inject prompt lines or Slack mention tokens.
 */
export function cleanSlackSpeakerName(value) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...text].slice(0, SLACK_SPEAKER_NAME_LIMIT).join('').trim();
}

/**
 * A display name Slack already attached to the event. bot_message events can
 * carry a per-message `username` and/or the bot's `bot_profile.name`;
 * app_mention events can also carry the mentioner's `user_profile`.
 */
export function slackEventSpeakerName(event) {
  if (!event || typeof event !== 'object') return '';
  const botProfile = event.bot_profile && typeof event.bot_profile === 'object'
    ? event.bot_profile : null;
  const userProfile = event.type === 'app_mention'
    && event.user_profile && typeof event.user_profile === 'object'
    ? event.user_profile : null;
  for (const candidate of [
    event.username,
    botProfile?.name,
    userProfile?.display_name,
    userProfile?.real_name,
    userProfile?.name,
    userProfile?.first_name,
  ]) {
    const name = cleanSlackSpeakerName(candidate);
    if (name) return name;
  }
  return '';
}

/**
 * Label one group turn for the shared bridge prompt only, through the
 * ephemeral `promptSpeakerName` hook. A message without an event-carried
 * display name is left exactly as normalized: no sender-ID fallback, no
 * lookup, and no contextSource, group-history or author-record fields.
 */
export function applySlackPromptSpeakerName(message, event) {
  if (!message || message.kind !== 'group') return message;
  const name = slackEventSpeakerName(event);
  if (name) message.promptSpeakerName = name;
  return message;
}
