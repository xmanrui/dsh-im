// Walk just the enclosing ISO BMFF boxes. A byte search can match "mvhd"
// inside compressed media. Invalid sizes must never advance beyond the parent.
function boxPayload(bytes, type) {
  if (!bytes) return;
  for (let offset = 0; offset + 8 <= bytes.length;) {
    let size = bytes.readUInt32BE(offset);
    const header = size === 1 ? 16 : 8;
    if (offset + header > bytes.length) return;
    if (size === 1) size = Number(bytes.readBigUInt64BE(offset + 8));
    else if (size === 0) size = bytes.length - offset;
    if (size < header || size > bytes.length - offset) return;
    if (bytes.toString('latin1', offset + 4, offset + 8) === type) {
      return bytes.subarray(offset + header, offset + size);
    }
    offset += size;
  }
}

// Feishu expects milliseconds at upload time. Omit this optional field for
// fragmented movies with unknown duration or incomplete/unsupported headers.
export function mp4DurationMs(bytes) {
  const header = boxPayload(boxPayload(bytes, 'moov'), 'mvhd');
  if (!header || (header[0] !== 0 && header[0] !== 1)) return;
  const wide = header[0] === 1;
  const scaleOffset = wide ? 20 : 12;
  if (header.length < scaleOffset + (wide ? 12 : 8)) return;
  const scale = header.readUInt32BE(scaleOffset);
  if (!scale) return;
  const ticks = wide
    ? Number(header.readBigUInt64BE(scaleOffset + 4))
    : header.readUInt32BE(scaleOffset + 4);
  if (!Number.isSafeInteger(ticks) || (!wide && ticks === 0xffffffff)) return;
  const duration = Math.round(ticks / scale * 1000);
  if (duration > 0 && duration <= 0x7fffffff) return duration;
}
