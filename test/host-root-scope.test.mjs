import assert from 'node:assert/strict';
import test from 'node:test';
import { rootScope } from '../plugin-src/host/root-scope.mjs';
import { harnessConnection } from '../plugin-src/host/harness-connection.mjs';

test('Cordis symbol root wins without accessing the guarded legacy getter', () => {
  const root = {};
  const ctx = { typertGateway: { invoke() {}, stream() {} }, [Symbol.for('cordis.root')]: root, get root() { throw new Error('without inject'); } };
  assert.equal(rootScope(ctx), root);
  assert.equal(harnessConnection(ctx).interactionScope, root);
});

test('root scope preserves legacy and bare contexts when proxy reads fail', () => {
  const root = {};
  assert.equal(rootScope({ root }), root);
  const legacy = new Proxy({ root }, { get(target, key) {
    if (typeof key === 'symbol') throw new Error('guarded symbol');
    return target[key];
  } });
  assert.equal(rootScope(legacy), root);
  const bare = new Proxy({}, { get() { throw new Error('guarded'); } });
  assert.equal(rootScope(bare), bare);
  assert.equal(rootScope(null), null);
  assert.equal(rootScope(undefined), undefined);
});
