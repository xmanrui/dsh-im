import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentScopedToolRegistry,
  installAgentToolVisibility,
} from '../src/channels/shared/agent-tool-visibility.mjs';

const NAMES = ['dsh_im_group_history', 'dsh_im_group_file', 'dsh_im_return_file'];

function fakeCtx(agents) {
  const listeners = new Map();
  return {
    listeners,
    ctx: {
      agents: {
        list: () => [...agents.values()],
        get: (id) => agents.get(id),
      },
      on(name, callback, options) {
        listeners.set(name, { callback, options });
        return () => listeners.delete(name);
      },
    },
  };
}

function fill(registry) {
  for (const name of NAMES) registry.register({ name, description: '', parameters: {}, execute: () => null });
  return registry;
}

test('AgentScopedToolRegistry hides every tool until an Agent is given names', () => {
  const registry = fill(new AgentScopedToolRegistry());
  const agent = { session: { id: 's1' } };
  assert.deepEqual(registry.getAll().map((tool) => tool.name), NAMES);
  assert.deepEqual(registry.getAll(agent), []);
  assert.equal(registry.get('dsh_im_return_file', agent), undefined);

  registry.set(agent, ['dsh_im_return_file']);
  assert.deepEqual(registry.getAll(agent).map((tool) => tool.name), ['dsh_im_return_file']);
  assert.equal(registry.get('dsh_im_return_file', agent)?.name, 'dsh_im_return_file');
  assert.equal(registry.get('dsh_im_group_history', agent), undefined);
  assert.equal(registry.get('dsh_im_return_file')?.name, 'dsh_im_return_file');

  // Another Agent keeps its own set; an empty list hides everything again.
  const other = { session: { id: 's2' } };
  assert.deepEqual(registry.getAll(other), []);
  registry.set(agent, []);
  assert.deepEqual(registry.getAll(agent), []);

  assert.throws(() => registry.set(agent, ['not_registered']), /not registered/);
  assert.throws(() => registry.register({ name: 'dsh_im_return_file' }), /already registered/);
});

test('installAgentToolVisibility refreshes on creation, binding changes and pre-step', async () => {
  const registry = fill(new AgentScopedToolRegistry());
  // One Session may be bound by several conversations at once; it stays
  // visible until the last binding goes away.
  const bindings = new Map([['session-bound', 1]]);
  const agents = new Map([
    ['session-bound', { session: { id: 'session-bound' } }],
    ['session-web', { session: { id: 'session-web' } }],
  ]);
  const { ctx, listeners } = fakeCtx(agents);
  assert.equal(installAgentToolVisibility(ctx, {
    registry,
    isBound: (session) => (bindings.get(session?.id) ?? 0) > 0,
  }), true);

  // Agents created before the installer are evaluated by the load-time pass.
  assert.deepEqual(registry.getAll(agents.get('session-bound')).map((tool) => tool.name), NAMES);
  assert.deepEqual(registry.getAll(agents.get('session-web')), []);
  for (const name of ['agent/created', 'agent/pre-step', 'dsh-im/session-pre-bind', 'dsh-im/session-unbind']) {
    assert.equal(listeners.get(name)?.options?.global, true, name);
  }

  // A new bound Agent gets the tools as soon as it is created.
  const boundAgent = { session: { id: 'session-new' } };
  agents.set('session-new', boundAgent);
  bindings.set('session-new', 1);
  listeners.get('agent/created').callback({ agent: boundAgent });
  assert.deepEqual(registry.getAll(boundAgent).map((tool) => tool.name), NAMES);

  // A second conversation binding the same Session keeps it visible after
  // the first one switches away (the unbind event only refreshes).
  bindings.set('session-bound', 2);
  bindings.set('session-bound', 1);
  listeners.get('dsh-im/session-unbind').callback({ sessionId: 'session-bound' });
  assert.deepEqual(registry.getAll(agents.get('session-bound')).map((tool) => tool.name), NAMES);
  bindings.set('session-bound', 0);
  listeners.get('dsh-im/session-unbind').callback({ sessionId: 'session-bound' });
  assert.deepEqual(registry.getAll(agents.get('session-bound')), []);

  // A direct /session binding makes an existing Agent visible immediately.
  bindings.set('session-web', 1);
  listeners.get('dsh-im/session-pre-bind').callback({ sessionId: 'session-web' });
  assert.deepEqual(registry.getAll(agents.get('session-web')).map((tool) => tool.name), NAMES);

  // The next step re-evaluates the predicate even if no event was observed.
  bindings.set('session-web', 0);
  const decision = { kind: 'accept' };
  const returned = await listeners.get('agent/pre-step').callback(
    { agent: agents.get('session-web') },
    async () => decision,
  );
  assert.equal(returned, decision);
  assert.deepEqual(registry.getAll(agents.get('session-web')), []);
});
