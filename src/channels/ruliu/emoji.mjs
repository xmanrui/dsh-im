/**
 * Ruliu native face/emoji messages are often collapsed to the literal text
 * "[表情]" in the real-time payload. The message-detail API still carries the
 * original blocks, including each face's id and display name.
 */

export function faceLabel(block) {
  const name = typeof block?.name === 'string' ? block.name.trim() : '';
  if (name !== '') return `[${name}]`;
  const id = block?.id ?? block?.faceId ?? block?.faceid;
  return id === undefined || id === null || String(id) === '' ? '[表情]' : `[表情:${String(id)}]`;
}

export function replaceFacePlaceholders(text, blocks) {
  if (typeof text !== 'string' || !Array.isArray(blocks)) return text;
  const faces = blocks
    .filter((block) => String(block?.type ?? '').toLowerCase() === 'face')
    .map(faceLabel);
  if (faces.length === 0) return text;
  let index = 0;
  return text.replace(/\[表情\]/gu, () => faces[index++] ?? '[表情]');
}
