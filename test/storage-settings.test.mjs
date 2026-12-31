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
test('saved target uses a masked summary and a parameterless probe', async t => {
  const calls = [];
  const ui = await mount(t, async (method, payload) => {
    calls.push([method, payload]);
    return { ok: true, value: method === 'probe' ? { connected: true } : {
      ...local, mode: 'remote', phase: 'ready', config, runtime: { ...local.runtime, ready: true } } };
  });
  assert.doesNotMatch(ui.text(), /password/);
  assert.match(ui.text(), /••••/);
  await ui.click('测试连接');
  assert.deepEqual(calls[1], ['probe', {}]);
  await ui.click('更换凭据');
  assert.match(ui.text(), /password/);
  await ui.click('取消');
  assert.doesNotMatch(ui.text(), /password/);
});
for (const method of ['migrate', 'attach']) test(`storage ${method} reuses the tested draft`, async t => {
  const calls = [];
  const ui = await mount(t, async (action, payload) => {
    calls.push([action, payload]);
    if (action === 'status') return { ok: true, value: { ...local, runtime: { ...local.runtime, ready: true } } };
    if (action === 'inspect') return { ok: true, value: { kind: method === 'attach' ? 'existing' : 'empty', documents: 2 } };
    return { ok: false, error: { code: 'STORAGE_BUSY', message: 'synthetic-secret' } };
  });
  await ui.fill();
  await ui.click('检测目标存储');
  assert.deepEqual(calls[1], ['inspect', { config, credentials }]);
  assert.doesNotMatch(ui.text(), method === 'attach' ? /迁移当前数据/ : /使用已有数据/);
  await ui.click(method === 'attach' ? '使用已有数据' : '迁移当前数据');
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
