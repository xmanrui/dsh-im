const RULIU_IMAGE_MAX_BYTES = 1024 * 1024;
const COMPRESS_SIDES = [2048, 1536, 1280, 1024, 800];
const COMPRESS_QUALITIES = [80, 70, 60, 50, 40];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let sharpPromise;

async function loadSharp() {
  sharpPromise ??= import('sharp')
    .then((module) => module.default ?? module)
    .catch(() => null);
  return sharpPromise;
}

function isJpegOrPng(bytes) {
  return (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8)
    || (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE));
}

function artifactError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Ruliu image messages carry raw base64 in the JSON body, with a 1 MB raw
 * byte limit and JPG/PNG expectations. Reuse the bytes when they already fit;
 * otherwise convert/resize with the optional sharp dependency (dsh-im already
 * uses it for model image input).
 */
export async function prepareRuliuImageBase64(file) {
  const bytes = Buffer.isBuffer(file?.bytes)
    ? file.bytes
    : file?.bytes instanceof Uint8Array
      ? Buffer.from(file.bytes)
      : Buffer.from(file?.bytes ?? []);
  if (bytes.length === 0) throw artifactError('artifact-empty', '结果图片为空，未发送。');
  const mediaType = String(file?.mediaType ?? '').toLowerCase();
  if (bytes.length <= RULIU_IMAGE_MAX_BYTES
    && (mediaType === 'image/jpeg' || mediaType === 'image/png' || isJpegOrPng(bytes))) {
    return bytes.toString('base64');
  }
  const sharp = await loadSharp();
  if (!sharp) {
    throw artifactError(
      bytes.length > RULIU_IMAGE_MAX_BYTES ? 'artifact-too-large' : 'artifact-provider-unavailable',
      '如流图片消息需要 JPG/PNG 且不超过 1 MB；当前环境缺少 sharp，无法转换或压缩。',
    );
  }
  let smallest = null;
  for (const side of COMPRESS_SIDES) {
    for (const quality of COMPRESS_QUALITIES) {
      let output;
      try {
        output = await sharp(bytes, { animated: false })
          .rotate()
          .resize({
            width: side,
            height: side,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality })
          .toBuffer();
      } catch {
        continue;
      }
      if (output.length <= RULIU_IMAGE_MAX_BYTES) return output.toString('base64');
      if (smallest === null || output.length < smallest.length) smallest = output;
    }
  }
  throw artifactError(
    'artifact-too-large',
    `如流图片压缩后仍超过 1 MB 限制${smallest ? `（最小 ${smallest.length} 字节）` : ''}。`,
  );
}

export { RULIU_IMAGE_MAX_BYTES };
