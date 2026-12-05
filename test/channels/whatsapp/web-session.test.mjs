import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { createWhatsappWebSession } from '../../../src/channels/whatsapp/whatsapp-web-session.mjs';

const RECOMMENDED = [2, 3000, 1056491763];
const LIVE = [2, 3000, 1056658690];

async function fixture(t, options = {}) {
  const authDir = await mkdtemp(join(tmpdir(), 'dsh-whatsapp-version-'));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const sockets = [];
  const lookups = [];
  const disconnected = [];
  const qrs = [];
  let saves = 0;
  const state = {
    creds: { registered: true, me: { id: '16505550123@s.whatsapp.net', name: 'Test' } },
    keys: { get: async () => ({}), set: async () => {} },
  };
  const session = await createWhatsappWebSession({
    authDir,
    logger: { info() {}, warn() {} },
    onQr: (qr) => qrs.push(qr),
    onDisconnect: (value) => disconnected.push(value),
    loadAuthState: async () => ({ state, saveCreds: async () => { saves += 1; } }),
    resolveVersion: async (request) => {
      lookups.push(request);
      return request.live ? LIVE : RECOMMENDED;
    },
    ...options,
    makeSocket: (config) => {
      const socket = {
        config, ev: new EventEmitter(), ends: 0, logouts: 0,
        async end() { this.ends += 1; },
        async logout() { this.logouts += 1; },
      };
      sockets.push(socket);
      return socket;
    },
  });
  void session.ready.catch(() => {});
  t.after(() => session.close());
  return { session, sockets, lookups, disconnected, qrs, state, saves: () => saves };
}

function disconnect(socket, status) {
  socket.ev.emit('connection.update', {
    connection: 'close', lastDisconnect: { error: { output: { statusCode: status } } },
  });
}

async function waitFor(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Expected session transition did not occur');
}

test('WhatsApp 405 refreshes the version once and reconnects with existing credentials', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.sockets[0].config.version, RECOMMENDED);
  disconnect(f.sockets[0], 405);
  disconnect(f.sockets[0], 405); // A repeated close must not start another refresh.
  await waitFor(() => f.sockets.length === 2);
  assert.equal(f.lookups.length, 2);
  assert.equal(f.lookups[1].live, true);
  assert.deepEqual(f.lookups[1].fallbackVersion, RECOMMENDED);
  assert.deepEqual(f.sockets[1].config.version, LIVE);
  assert.equal(f.sockets[0].config.auth, f.state);
  assert.equal(f.sockets[1].config.auth, f.state);
  assert.equal(f.state.creds.registered, true);
  assert.equal(f.sockets[0].ends, 1);
  assert.equal(f.sockets[0].logouts, 0);
  f.sockets[0].ev.emit('connection.update', { connection: 'open', qr: 'stale-qr' });
  assert.deepEqual(f.qrs, []);
  f.sockets[1].ev.emit('connection.update', { connection: 'open' });
  assert.equal((await f.session.ready).accountJid, f.state.creds.me.id);
  assert.deepEqual(f.disconnected, []);
});

test('WhatsApp repeated 405 fails with status evidence instead of looping or logging out', async (t) => {
  const f = await fixture(t);
  disconnect(f.sockets[0], 405);
  await waitFor(() => f.sockets.length === 2);
  disconnect(f.sockets[1], 405);
  await assert.rejects(f.session.ready, (error) => {
    assert.equal(error.code, 'version-rejected');
    assert.equal(error.statusCode, 405);
    assert.equal(error.cause.output.statusCode, 405);
    return true;
  });
  assert.equal(f.lookups.length, 2);
  assert.equal(f.sockets.length, 2);
  assert.ok(f.sockets.every((socket) => socket.logouts === 0));
});

test('WhatsApp QR pairing still restarts after version recovery and persists credentials', async (t) => {
  const f = await fixture(t);
  f.state.creds = { registered: false };
  disconnect(f.sockets[0], 405);
  await waitFor(() => f.sockets.length === 2);
  f.sockets[1].ev.emit('connection.update', { qr: 'new-qr' });
  assert.deepEqual(f.qrs, ['new-qr']);
  f.state.creds = { registered: true, me: { id: '16505550123@s.whatsapp.net' } };
  f.sockets[1].ev.emit('creds.update', f.state.creds);
  disconnect(f.sockets[1], DisconnectReason.restartRequired);
  await waitFor(() => f.sockets.length === 3);
  assert.equal(f.saves(), 1);
  assert.deepEqual(f.sockets[2].config.version, LIVE);
  assert.equal(f.lookups.length, 2);
  f.sockets[2].ev.emit('connection.update', { connection: 'open' });
  await f.session.ready;
});

test('WhatsApp does not refresh versions for other disconnect reasons', async (t) => {
  for (const status of [DisconnectReason.loggedOut, DisconnectReason.connectionLost]) {
    await t.test(String(status), async (t) => {
      const f = await fixture(t);
      disconnect(f.sockets[0], status);
      await assert.rejects(f.session.ready, {
        code: status === DisconnectReason.loggedOut ? 'logged-out' : 'connection-closed',
      });
      assert.equal(f.lookups.length, 1);
      assert.equal(f.sockets.length, 1);
    });
  }
});

test('WhatsApp reports 405 after ready to the runtime without replacing its socket', async (t) => {
  const f = await fixture(t);
  f.sockets[0].ev.emit('connection.update', { connection: 'open' });
  await f.session.ready;
  disconnect(f.sockets[0], 405);
  assert.equal(f.disconnected.length, 1);
  assert.equal(f.disconnected[0].loggedOut, false);
  assert.equal(f.disconnected[0].error.statusCode, 405);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.session.socket, f.sockets[0]);
});

test('WhatsApp cancellation during initial version lookup never creates a socket', async (t) => {
  const controller = new AbortController();
  let madeSocket = false;
  const authDir = await mkdtemp(join(tmpdir(), 'dsh-whatsapp-cancel-'));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  await assert.rejects(createWhatsappWebSession({
    authDir, onQr() {}, signal: controller.signal,
    loadAuthState: async () => ({ state: { keys: { set() {} } } }),
    resolveVersion: async () => { controller.abort(); return RECOMMENDED; },
    makeSocket: () => { madeSocket = true; },
  }), { name: 'AbortError' });
  assert.equal(madeSocket, false);
});

test('WhatsApp close, logout and caller abort cancel an in-flight 405 lookup', async (t) => {
  for (const action of ['close', 'logout', 'abort']) {
    await t.test(action, async (t) => {
      const controller = new AbortController();
      let refreshSignal;
      const f = await fixture(t, {
        signal: controller.signal,
        resolveVersion: async ({ live, signal }) => {
          if (!live) return RECOMMENDED;
          refreshSignal = signal;
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      });
      disconnect(f.sockets[0], 405);
      await waitFor(() => refreshSignal);
      if (action === 'abort') controller.abort();
      else await f.session[action]();
      await assert.rejects(f.session.ready, { name: 'AbortError' });
      assert.equal(refreshSignal.aborted, true);
      assert.equal(f.sockets.length, 1);
    });
  }
});
