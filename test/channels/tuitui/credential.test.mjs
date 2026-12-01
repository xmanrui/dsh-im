import assert from 'node:assert/strict';
import test from 'node:test';

import {
  inspectTuituiToken,
  parseTuituiCredential,
  tuituiCredentialToken,
} from '../../../src/channels/tuitui/tuitui-api.mjs';

test('tuitui splits the stored credential on the first separator only', () => {
  assert.deepEqual(parseTuituiCredential('app-1:secret:with:colons'), {
    appId: 'app-1',
    appSecret: 'secret:with:colons',
  });
  assert.deepEqual(parseTuituiCredential('app-1:secret'), {
    appId: 'app-1',
    appSecret: 'secret',
  });
  for (const invalid of [null, '', '   ', 'no-separator', ':secret', 'app-1:', 'app-1:  ']) {
    assert.equal(parseTuituiCredential(invalid), null, String(invalid));
  }
  assert.equal(parseTuituiCredential('a'.repeat(4_096) + ':secret'), null);
});

test('tuitui rebuilds the same credential from the two form fields', () => {
  assert.equal(tuituiCredentialToken({ appId: ' app-1 ', appSecret: ' secret ' }), 'app-1:secret');
  assert.equal(tuituiCredentialToken({ appId: 'app-1' }), null);
  assert.equal(tuituiCredentialToken({ appSecret: 'secret' }), null);
  assert.equal(tuituiCredentialToken({}), null);
});

test('tuitui identity inspection uses the App ID as platformId and the account as username', async () => {
  const calls = [];
  const identity = await inspectTuituiToken('app-1:secret', {
    createClient(credential) {
      calls.push(credential);
      return {
        property: {
          async info() { return { account: 'bot-account', name: '推推机器人' }; },
        },
      };
    },
  });
  assert.deepEqual(calls, [{ appId: 'app-1', appSecret: 'secret' }]);
  assert.deepEqual(identity, {
    platformId: 'app-1',
    name: '推推机器人',
    username: 'bot-account',
  });
});

test('tuitui identity inspection falls back to the account name and rejects unusable answers', async () => {
  const withoutName = await inspectTuituiToken('app-1:secret', {
    createClient: () => ({
      property: { async info() { return { account: 'bot-account' }; } },
    }),
  });
  assert.equal(withoutName.name, 'bot-account');

  await assert.rejects(
    () => inspectTuituiToken('app-1:secret', {
      createClient: () => ({ property: { async info() { return {}; } } }),
    }),
    (error) => error.code === 'invalid-identity',
  );
  await assert.rejects(
    () => inspectTuituiToken('broken', { createClient: () => assert.fail('must not be called') }),
    (error) => error.code === 'invalid-credential',
  );
});
