/**
 * The application's root Cordis context.
 *
 * `root` used to be an ordinary property of every context. Cordis 4.2 moved it
 * onto the symbol key `Symbol.for('cordis.root')` and made a plain `ctx.root`
 * read throw `cannot get property "root" without inject`, so every caller that
 * treated it as a property now dies at activation time.
 *
 * The symbol read is legal on both versions: 4.1 already installs the same
 * symbol on every context, 4.2 keeps the property behind a guard. Reading the
 * property stays as a fallback for hosts that predate the symbol.
 */
const ROOT_SYMBOL = Symbol.for('cordis.root');

/**
 * Resolve the root context of `ctx`, falling back to `ctx` itself.
 * @param ctx - any Cordis context, possibly undefined.
 * @returns the root context, or `ctx` when no root can be read.
 */
export function rootScope(ctx) {
  try {
    const root = ctx?.[ROOT_SYMBOL];
    if (root) return root;
  } catch {
    // A context that refuses symbol reads still accepts the property below.
  }
  try {
    return ctx?.root ?? ctx;
  } catch {
    return ctx;
  }
}
