import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { prepareBotWorkspace } from '../src/channels/shared/default-workspace.mjs';
import { HarnessClient } from '../src/channels/shared/harness-client.mjs';

async function fixture(t, clientOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-group-im-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { defaultWorkspace: workspace, ungroupedWorkspace } = await prepareBotWorkspace({ dshHome: root });
  const client = new HarnessClient({ apiProxy: {}, workspace, ungroupedWorkspace, ...clientOptions });
  client.ensureRunning = async () => true;
  return { root, workspace, client };
}

test('groupImWorkspace registers the reserved IM directory and creates grouped Sessions', async (t) => {
  const { workspace, client } = await fixture(t, { groupImWorkspace: true });
  const calls = [];
  client.rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'workspace.list') return { items: [] };
    if (method === 'workspace.create') return { workspace: { workspaceId: 'im-group' } };
    assert.equal(method, 'session.create');
    return { sessionId: 'session-1' };
  };

  assert.equal(await client.createSession(), 'session-1');
  // The directory is prepared, the group is registered, and the Session joins it
  // by id instead of falling back to an ungrouped `cwd`.
  assert.equal((await stat(workspace)).isDirectory(), true);
  assert.deepEqual(calls, [
    { method: 'workspace.list', payload: {} },
    { method: 'workspace.create', payload: { path: workspace } },
    { method: 'session.create', payload: { workspaceId: 'im-group' } },
  ]);
});

test('groupImWorkspace reuses an existing group for the same canonical path', async (t) => {
  const { workspace, client } = await fixture(t, { groupImWorkspace: true });
  const calls = [];
  client.rpc = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'workspace.list') return { items: [{ workspaceId: 'existing-im', path: workspace, sessionIds: [] }] };
    assert.equal(method, 'session.create', 'an existing group must not be re-created');
    return { sessionId: 'session-2' };
  };
  assert.equal(await client.createSession(), 'session-2');
  assert.deepEqual(calls, [
    { method: 'workspace.list', payload: {} },
    { method: 'session.create', payload: { workspaceId: 'existing-im' } },
  ]);
});

test('without the switch the reserved IM directory stays ungrouped', async (t) => {
  const { workspace, client } = await fixture(t);
  const calls = [];
  client.rpc = async (method, payload) => {
    calls.push({ method, payload });
    assert.equal(method, 'session.create');
    return { sessionId: 'session-3' };
  };
  assert.equal(await client.createSession(), 'session-3');
  assert.deepEqual(calls, [{ method: 'session.create', payload: { cwd: workspace } }]);
  assert.equal(await client.shouldBypassGrouping(workspace), true);
});

test('shouldBypassGrouping is false for the reserved directory when the switch is on', async (t) => {
  const { workspace, client } = await fixture(t, { groupImWorkspace: true });
  assert.equal(await client.isUngroupedWorkspace(workspace), true);
  assert.equal(await client.shouldBypassGrouping(workspace), false);
});

test('a selected project directory keeps normal grouping in both modes', async (t) => {
  for (const groupImWorkspace of [false, true]) {
    const { root, client, workspace } = await fixture(t, { groupImWorkspace });
    const project = join(root, 'project');
    await mkdir(project);
    const calls = [];
    client.rpc = async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'workspace.list') return { items: [] };
      if (method === 'workspace.create') return { workspace: { workspaceId: 'project' } };
      assert.equal(method, 'session.create');
      return { sessionId: 'session-4' };
    };
    await client.createSession({ workspace: project });
    assert.deepEqual(calls.at(-1), { method: 'session.create', payload: { workspaceId: 'project' } });
    assert.equal(await client.shouldBypassGrouping(project), false);
    await rm(workspace, { recursive: true, force: true });
  }
});
