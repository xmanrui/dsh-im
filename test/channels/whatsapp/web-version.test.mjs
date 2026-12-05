import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CONNECTION_CONFIG } from '@whiskeysockets/baileys';
import { resolveWhatsappWebVersion } from '../../../src/channels/whatsapp/whatsapp-web-version.mjs';

const RECOMMENDED = [2, 3000, 1056491763];
const LIVE = [2, 3000, 1056658690];
const logger = { info() {}, warn() {} };

test('WhatsApp resolves the recommended upstream version with a cancellable request', async () => {
  const version = await resolveWhatsappWebVersion({
    logger,
    fetchImpl: async (url, { signal }) => {
      assert.equal(url, 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts');
      assert.ok(signal instanceof AbortSignal);
      return new Response(`// headers may move\nconst version = [ ${RECOMMENDED.join(', ')} ]`);
    },
    fetchWebVersion: async () => assert.fail('Live lookup is only needed on 405'),
  });
  assert.deepEqual(version, RECOMMENDED);
});

test('WhatsApp live refresh uses a successful live result', async () => {
  assert.deepEqual(await resolveWhatsappWebVersion({
    live: true,
    logger,
    fetchImpl: async () => assert.fail('Live refresh must not reuse the upstream recommendation'),
    fetchWebVersion: async ({ signal }) => {
      assert.ok(signal instanceof AbortSignal);
      return { version: LIVE, isLatest: true };
    },
  }), LIVE);
});

test('WhatsApp recommended lookup failures fall back to the bundled version', async (t) => {
  for (const [name, fetchImpl] of [
    ['network error', async () => { throw new Error('offline'); }],
    ['HTTP error', async () => new Response('unavailable', { status: 503 })],
    ['changed upstream format', async () => new Response('no version here')],
    ['invalid version', async () => new Response('const version = [2, 3000, 99999999999999999999]')],
  ]) {
    await t.test(name, async () => {
      const warnings = [];
      assert.deepEqual(await resolveWhatsappWebVersion({
        fetchImpl, logger: { warn: (message) => warnings.push(message) },
      }), DEFAULT_CONNECTION_CONFIG.version);
      assert.match(warnings[0], /fallback/);
    });
  }
});

test('WhatsApp failed live refresh preserves the previous version instead of trusting the bundled result', async (t) => {
  for (const result of [
    { version: DEFAULT_CONNECTION_CONFIG.version, isLatest: false, error: new Error('offline') },
    { version: [2, 3000, NaN], isLatest: true },
  ]) {
    await t.test(JSON.stringify(result), async () => {
      assert.deepEqual(await resolveWhatsappWebVersion({
        live: true, logger, fallbackVersion: RECOMMENDED,
        fetchWebVersion: async () => result,
      }), RECOMMENDED);
    });
  }
});

test('WhatsApp version lookup times out and falls back', async (t) => {
  // AbortSignal.timeout is unref'ed; keep the event loop alive for the test.
  const keepAlive = setTimeout(() => {}, 1_000);
  t.after(() => clearTimeout(keepAlive));
  assert.deepEqual(await resolveWhatsappWebVersion({
    logger, timeoutMs: 5,
    fetchImpl: async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  }), DEFAULT_CONNECTION_CONFIG.version);
});

test('WhatsApp caller cancellation does not fall back, including when Baileys swallows the abort', async (t) => {
  for (const live of [false, true]) {
    await t.test(live ? 'live' : 'recommended', async () => {
      const controller = new AbortController();
      const lookup = async () => {
        controller.abort();
        return { version: DEFAULT_CONNECTION_CONFIG.version, isLatest: false };
      };
      await assert.rejects(resolveWhatsappWebVersion({
        live, logger, signal: controller.signal,
        fetchImpl: lookup, fetchWebVersion: lookup,
      }), { name: 'AbortError' });
    });
  }
});
