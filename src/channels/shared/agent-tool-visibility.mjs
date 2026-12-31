/**
 * Per-Agent tool visibility for a fixed set of IM-only tools.
 *
 * The host includes this registry into its tool service once; every Agent sees
 * none of these tools until `set(agent, names)` turns some on for that exact
 * Agent. The visible set follows a Session-level predicate (whether the
 * Session is bound to an IM conversation), refreshed when an Agent is created,
 * before every model step and whenever a conversation binding changes.
 */

/** Registry implementing the host `get`/`getAll` view for `ctx.tools.include`. */
export class AgentScopedToolRegistry {
  #tools = new Map();
  #visible = new WeakMap();

  /** Register a tool for this registry; the returned disposer removes it. */
  register(tool) {
    const name = tool?.name;
    if (typeof name !== 'string' || !name) throw new TypeError('A tool needs a name.');
    if (this.#tools.has(name)) throw new Error(`Tool "${name}" is already registered.`);
    this.#tools.set(name, tool);
    return () => { if (this.#tools.get(name) === tool) this.#tools.delete(name); };
  }

  /**
   * Replace the tools one Agent sees. `[]` hides every tool for that Agent;
   * other Agents keep their own sets.
   */
  set(agent, names) {
    if (agent === null || typeof agent !== 'object' || typeof agent === 'function') {
      throw new TypeError('A tool visibility scope needs an Agent.');
    }
    const requested = [...(names ?? [])];
    for (const name of requested) {
      if (!this.#tools.has(name)) throw new Error(`Tool "${name}" is not registered.`);
    }
    this.#visible.set(agent, new Set(requested));
  }

  /** Only an Agent's activated names resolve; the unscoped view lists everything. */
  get(name, scope) {
    if (scope !== undefined && this.#visible.get(scope)?.has(name) !== true) return undefined;
    return this.#tools.get(name);
  }

  /** Every registered tool without a scope; only the activated names for one Agent. */
  getAll(scope) {
    const tools = [...this.#tools.values()];
    if (scope === undefined) return tools;
    const names = this.#visible.get(scope);
    return names === undefined ? [] : tools.filter((tool) => names.has(tool.name));
  }
}

/**
 * Keep the Agent-scoped tool visibility in step with the Session binding.
 *
 * - `agent/created`, a load-time pass over `ctx.agents.list()`, and
 *   `agent/pre-step` (after the step is accepted, before its tools are listed)
 *   all evaluate the predicate again.
 * - `dsh-im/session-pre-bind` / `dsh-im/session-unbind` refresh the Agent of
 *   the bound Session right away so the next step sees the change.
 * - The predicate reads the channel state rather than counting events, so a
 *   Session still bound to another conversation stays visible after one
 *   conversation switches away.
 *
 * Listeners are global: the plugin's own context carries a different scope tag
 * than the Agent/Session events, which are dispatched through a scoped carrier.
 */
export function installAgentToolVisibility(ctx, { registry, isBound, toolNames } = {}) {
  if (typeof ctx?.on !== 'function' || typeof registry?.set !== 'function' || typeof isBound !== 'function') {
    return false;
  }
  const names = Array.isArray(toolNames) ? [...toolNames] : registry.getAll().map((tool) => tool.name);
  const refresh = (agent) => {
    if (!agent) return;
    registry.set(agent, isBound(agent.session) ? names : []);
  };
  const refreshSession = (binding) => {
    const sessionId = binding?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const agent = ctx.agents?.get?.(sessionId);
    if (agent) refresh(agent);
  };
  ctx.on('agent/created', ({ agent }) => refresh(agent), { global: true });
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    refresh(payload?.agent);
    return decision;
  }, { global: true });
  ctx.on('dsh-im/session-pre-bind', refreshSession, { global: true });
  ctx.on('dsh-im/session-unbind', refreshSession, { global: true });
  for (const agent of ctx.agents?.list?.() ?? []) refresh(agent);
  return true;
}
