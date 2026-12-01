/**
 * Resolve the Cordis root context across runtime generations.
 *
 * Cordis 4.0 exposed the root context as a plain `ctx.root` property. Cordis 4.1
 * (shipped with DSH 0.2.6 and later) moved it behind
 * `Symbol.for('cordis.root')` and makes a plain `ctx.root` read throw
 * `cannot get property "root" without inject`. Every channel's production
 * controller resolves the root context during startup, so reading it the old way
 * aborted all channels on a 4.1 Host.
 */
const ROOT = Symbol.for('cordis.root');

/** Return the root context when the runtime exposes one, else the given context. */
export function rootContext(ctx) {
  if (!ctx || !['object', 'function'].includes(typeof ctx)) return ctx;
  try {
    const bySymbol = ctx[ROOT];
    if (bySymbol) return bySymbol;
  } catch {
    // Pre-4.1 hosts do not define the symbol; fall through to the legacy read.
  }
  try {
    const byProperty = ctx.root;
    if (byProperty) return byProperty;
  } catch {
    // 4.1+ hosts throw for the legacy property; the given context is the scope.
  }
  return ctx;
}
