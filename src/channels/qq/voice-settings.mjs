export const SET_QQ_VOICE_ENDPOINT = 'bot.voice.set';
// A conservative limit for short replies, also bounds decoding and encoding work.
export const QQ_VOICE_MAX_SECONDS = 60;

function validSeconds(value) {
  return Number.isInteger(value) && value >= 1 && value <= QQ_VOICE_MAX_SECONDS;
}

export function normalizeQqVoiceSettings(value) {
  return {
    enabled: value?.enabled === true,
    maxSeconds: validSeconds(value?.maxSeconds) ? value.maxSeconds : QQ_VOICE_MAX_SECONDS,
  };
}

export function validQqVoiceSettings(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 2
    && Object.hasOwn(value, 'enabled') && typeof value.enabled === 'boolean'
    && Object.hasOwn(value, 'maxSeconds') && validSeconds(value.maxSeconds);
}
