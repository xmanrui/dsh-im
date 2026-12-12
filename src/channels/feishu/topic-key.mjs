// Only a live Session binding can address a topic. These keys must never
// become manual delivery targets, DS Bot bindings or approval destinations.
export function isFeishuMessageId(value) {
  return typeof value === 'string' && /^om_[\w-]{1,509}$/.test(value);
}

/** Decode only the topic shapes minted by message-utils.mjs. */
export function parseFeishuTopicKey(key) {
  if (typeof key !== 'string') return null;
  const parts = key.split(':', 5);
  if (parts.length !== 4) return null;
  const [scope, id, type, value] = parts;
  const group = scope === 'group' && /^oc_[\w-]{1,509}$/.test(id);
  if (!group && !(scope === 'p2p' && /^ou_[\w-]{1,509}$/.test(id))) return null;
  if (type === 'managed' && isFeishuMessageId(value)) {
    return { ...(group ? { chatId: id } : { openId: id }), rootMessageId: value };
  }
  // A native thread ID identifies a container, not a replyable message.
  if (group && type === 'thread' && /^[\w-]{1,512}$/.test(value)) {
    return { chatId: id, threadId: value };
  }
  return null;
}
