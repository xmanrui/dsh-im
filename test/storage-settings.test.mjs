import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { GlobalSettingsPanel } from '../plugin-src/client/global-settings.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const config = { provider: 'minio', bucket: 'test', endpoint: 'http://localhost:9000', region: 'local', prefix: 'tenant' };
const credentials = { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret' };
const local = { mode: 'local', deployed: false, config: null, runtime: { ready: false, preinstalled: false, version: '0.50.0' } };
async function mount(t, rpcCall) {
  let view;
  const nodes = {};
  await act(async () => { view = create(React.createElement(GlobalSettingsPanel, { initialTab: 'storage', storageRpcCall: rpcCall }), {
    createNodeMock: ({ props }) => nodes[props.name] ??= { value: '' },
  }); });
  t.after(() => act(async () => view.unmount()));
  const click = async label => act(async () => {
    const button = view.root.findAllByType('button').find(b => b.children.join('') === label);
    assert.ok(button && !button.props.disabled, label);
    button.props.onClick();
  });
  const fill = async () => {
    for (const [name, value] of Object.entries(config)) await act(async () => view.root.findByProps({ name }).props.onChange({ target: { value } }));
    for (const [name, value] of Object.entries(credentials)) {
      assert.equal(view.root.findByProps({ name }).props.type, 'password');
      nodes[name].value = value;
    }
  };
  return { click, fill, nodes, text: () => JSON.stringify(view.toJSON()) };
}

test('storage tab detects only, installs explicitly and supports repair', async t => {
  const calls = [];
  const ui = await mount(t, async (method, payload) => {
    calls.push([method, payload]);
    return { ok: true, value: { ...local, runtime: { ...local.runtime, ready: method === 'install' } } };
  });
  assert.deepEqual(calls, [['status', {}]]);
  await ui.click('安装 OpenDAL');
  await ui.click('修复 OpenDAL');
  assert.deepEqual(calls.slice(1), [['install', {}], ['install', {}]]);
});
for (const method of ['migrate', 'attach']) test(`storage ${method} requires confirmation and fresh secrets`, async t => {
  const calls = [];
  const ui = await mount(t, async (action, payload) => {
    calls.push([action, payload]);
    if (action === 'status') return { ok: true, value: { ...local, runtime: { ...local.runtime, ready: true } } };
    if (action === 'probe') return { ok: true, value: { connected: true } };
    return { ok: false, error: { code: 'STORAGE_BUSY', message: 'synthetic-secret' } };
  });
  await ui.fill();
  await ui.click('测试连接');
  assert.equal(ui.nodes.secretAccessKey.value, '');
  assert.deepEqual(calls[1], ['probe', { config, credentials }]);
  await ui.fill();
  await ui.click(method === 'attach' ? '接入已有目标' : '迁移到远程');
  assert.equal(calls.length, 2);
  await ui.click(method === 'attach' ? '确认接入' : '确认迁移');
  assert.deepEqual(calls[2], [method, { config, credentials }]);
  assert.doesNotMatch(ui.text(), /synthetic/);
  assert.match(ui.text(), /忙/);
  await ui.click('刷新状态');
});
test('deployed preinstall is read-only', async t => {
  const ui = await mount(t, async () => ({ ok: true, value: { mode: 'remote', config, deployed: true, runtime: { ready: true, preinstalled: true, version: '0.50.0' } } }));
  assert.match(ui.text(), /部署/);
  assert.match(ui.text(), /预装/);
  assert.doesNotMatch(ui.text(), /password|修复 OpenDAL|安装 OpenDAL/);
});
