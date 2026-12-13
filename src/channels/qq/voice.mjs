import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import {
  detectFfmpeg, getMaxUploadSize, MediaFileType,
} from '@tencent-connect/qqbot-nodejs/protocol';
import { normalizeQqVoiceSettings } from './voice-settings.mjs';

const MAX_BYTES = getMaxUploadSize(MediaFileType.VOICE);
const SILK_HEADER = Buffer.from('\x02#!SILK_V3');
const DEMUXERS = new Map([
  ['audio/wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/amr', 'amr'],
  ['audio/ogg', 'ogg'], ['audio/mp4', 'mov'], ['audio/aac', 'aac'], ['audio/flac', 'flac'],
]);

// Tencent SILK stores one 20 ms packet after each little-endian length.
// Reject partial/empty packets instead of uploading an unplayable voice bubble.
function nativeSilk(bytes, maxSeconds) {
  if (!bytes.subarray(0, SILK_HEADER.length).equals(SILK_HEADER)) return { reason: 'invalid-silk' };
  let offset = SILK_HEADER.length;
  let frames = 0;
  while (offset + 2 <= bytes.length) {
    const size = bytes.readInt16LE(offset);
    if (size < 1 || offset + 2 + size > bytes.length) return { reason: 'invalid-silk' };
    offset += 2 + size;
    frames += 1;
    if (frames > maxSeconds * 50) return { reason: 'duration' };
  }
  return frames && offset === bytes.length ? { buffer: bytes } : { reason: 'invalid-silk' };
}

// Read only the verified snapshot, never reopen a user path. Decode one packet
// past the limit so overlong clips fall back intact instead of being truncated.
function decodeWithFfmpeg(command, format, bytes, maxSeconds, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
      '-f', format, '-i', 'pipe:0', '-map', '0:a:0', '-t', String(maxSeconds + 0.02),
      '-ar', '24000', '-ac', '1', '-f', 's16le', 'pipe:1',
    ], {
      encoding: 'buffer', windowsHide: true, signal, killSignal: 'SIGKILL',
      maxBuffer: (maxSeconds + 1) * 48_000,
    }, (error, pcm) => error ? reject(error) : resolve(pcm));
    // The decoder can close the pipe early at the duration limit or on bad input.
    child.stdin?.on('error', (error) => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin?.end(bytes);
  });
}

// Codec work is CPU-bound. Terminate it on cancellation without blocking other
// channels or detaching the original buffer needed for a normal file fallback.
async function encodeInWorker(bytes, format, maxSeconds, signal) {
  signal?.throwIfAborted();
  const url = new URL('./src/channels/qq/voice-worker.mjs', import.meta.resolve('@xmanrui/dsh-im/package.json'));
  const worker = new Worker(url, { workerData: { bytes, format, maxSeconds }, execArgv: [] });
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('QQ voice encoder stopped')));
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

export async function prepareQqVoice(file, { signal, maxSeconds, getFfmpeg = detectFfmpeg } = {}) {
  signal?.throwIfAborted();
  const { bytes, mediaType } = file;
  const limit = normalizeQqVoiceSettings({ maxSeconds }).maxSeconds;
  if (!bytes?.length || bytes.length > MAX_BYTES) return { reason: 'size' };
  if (mediaType === 'audio/silk') return nativeSilk(bytes, limit);
  const format = DEMUXERS.get(mediaType);
  if (!format) return { reason: 'format' };

  const ffmpeg = await getFfmpeg();
  signal?.throwIfAborted();
  if (!ffmpeg && format !== 'wav' && format !== 'mp3') return { reason: 'no-decoder' };
  const input = ffmpeg ? await decodeWithFfmpeg(ffmpeg, format, bytes, limit, signal) : bytes;
  if (ffmpeg && input.length > limit * 48_000) return { reason: 'duration' };
  const result = await encodeInWorker(input, ffmpeg ? 'pcm' : format, limit, signal);
  if (result.reason) return result;
  return nativeSilk(Buffer.from(result.bytes), limit);
}
