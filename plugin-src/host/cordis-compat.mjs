/**
 * Cordis 4.2 moved the root context from the string property `ctx.root`
 * to `ctx[Symbol.for('cordis.root')]`. In a fiber-backed plugin context the
 * proxy throws `cannot get property "root" without inject` on the old
 * string read, so a `ctx?.root ?? ctx` fallback never gets a chance to run.
 *
 * Probe the symbol first (shared across Cordis realms), then the legacy
 * property for older runtimes, and finally fall back to the given context.
 */
const CORDIS_ROOT = Symbol.for('cordis.root');

export function hostRootContext(ctx) {
  if (!ctx) return ctx;
  try {
    const bySymbol = ctx[CORDIS_ROOT];
    if (bySymbol) return bySymbol;
  } catch { /* non-Cordis context or getter that disallows reads */ }
  try {
    const byProperty = ctx.root;
    if (byProperty) return byProperty;
  } catch { /* Cordis 4.2 proxy guard: property "root" needs inject */ }
  return ctx;
}
