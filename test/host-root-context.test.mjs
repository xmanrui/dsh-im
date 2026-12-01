import assert from 'node:assert/strict';
import test from 'node:test';
import { rootContext } from '../plugin-src/host/root-context.mjs';

const ROOT = Symbol.for('cordis.root');

test('rootContext prefers the Cordis 4.1 root symbol', () => {
  const root = { name: 'root' };
  const child = { name: 'child', root: { name: 'legacy' } };
  Object.defineProperty(child, ROOT, { value: root });
  assert.equal(rootContext(child), root);
});

test('rootContext falls back to the legacy root property', () => {
  const root = { name: 'root' };
  assert.equal(rootContext({ root }), root);
});

test('rootContext keeps the given context when the Host throws for ctx.root', () => {
  const child = { name: 'child' };
  Object.defineProperty(child, 'root', {
    get() { throw new Error('cannot get property "root" without inject'); },
  });
  assert.equal(rootContext(child), child);
});

test('rootContext returns a context without root metadata unchanged', () => {
  const child = { name: 'child' };
  assert.equal(rootContext(child), child);
  assert.equal(rootContext(undefined), undefined);
  assert.equal(rootContext(null), null);
});
