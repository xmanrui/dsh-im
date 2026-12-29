import * as React from 'react';
import { h } from './i18n.js';

const fields = { provider: 'Provider', endpoint: 'Endpoint', bucket: 'Bucket', region: 'Region', prefix: 'Prefix' };
const empty = { provider: 's3', endpoint: '', bucket: '', region: '', prefix: '' };
const errors = new Map([
  ['STORAGE_BUSY', '存储忙，请稍后刷新状态。'],
  ['STORAGE_CONFIG_INVALID', '请检查所有配置和凭据。'],
  ['STORAGE_CONFLICT', '目标不为空，请检查前缀或接入已有目标。'],
  ['STORAGE_INCOMPLETE', '目标未完成，请从原来源重试迁移。'],
  ['STORAGE_VERIFY_FAILED', '目标校验失败，请检查数据。'],
  ['OPENDAL_NPM_UNAVAILABLE', 'npm 不可用，请预装 OpenDAL。'],
]);

export function StorageSettings({ rpcCall }) {
  const [status, setStatus] = React.useState(null);
  const [draft, setDraft] = React.useState(empty);
  const [confirm, setConfirm] = React.useState(null);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const active = React.useRef(null);
  const key = React.useRef(null);
  const secret = React.useRef(null);
  const id = React.useId();
  const run = React.useCallback(async (method, payload = {}) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setConfirm(null);
    setError(null);
    setNotice(null);
    let timer;
    try {
      const limit = { status: 5000, probe: 15000, retryStorage: 30000 }[method] ?? 120000;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject({ code: 'STORAGE_TIMEOUT' }), limit);
      });
      const result = await Promise.race([rpcCall(method, payload, method === 'status' ? controller.signal : undefined), timeout]);
      if (controller.signal.aborted) return;
      if (result?.ok !== true) throw result?.error;
      const value = result.value;
      if (method === 'probe') {
        if (value?.connected !== true) throw Error();
        setNotice('连接成功，请重新输入凭据后切换。');
        return;
      }
      const switching = method === 'migrate' || method === 'attach';
      if (typeof value?.deployed !== 'boolean' || !['local', 'remote'].includes(value.mode) ||
          (switching && value.mode !== 'remote') || (!switching && (typeof value.runtime?.ready !== 'boolean' ||
          typeof value.runtime.preinstalled !== 'boolean'))) throw Error();
      const config = value.mode === 'remote' ? Object.fromEntries(Object.keys(fields).map(name => {
        if (typeof value.config?.[name] !== 'string') throw Error();
        return [name, value.config[name]];
      })) : null;
      const { phase, lastError, lastWrite, failedFile } = value;
      setStatus(previous => ({ config, phase, lastError, lastWrite, failedFile, locked: method === 'status' && value.busy,
        deployed: value.deployed, runtime: switching ? previous.runtime : value.runtime }));
      if (config) setDraft(config);
      if (switching || phase === 'restart') setNotice('已切换，请重启 Host 后再恢复业务。');
    } catch (cause) {
      if (!controller.signal.aborted) {
        const code = cause?.rpcError?.code ?? cause?.code;
        setError(code === 'STORAGE_TIMEOUT' ? '请求超时，请刷新状态，勿重复提交。' : errors.get(code) ?? '操作失败，请检查配置和权限并刷新状态。');
        if (method !== 'probe') setStatus(null);
      }
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [rpcCall]);
  React.useEffect(() => {
    void run('status');
    return () => { active.current?.abort(); active.current = null; };
  }, [run]);
  function submit(method) {
    if (active.current) return;
    const credentials = { accessKeyId: key.current.value, secretAccessKey: secret.current.value };
    if (![...Object.values(draft), ...Object.values(credentials)].every(value => value.trim())) {
      setError(errors.get('STORAGE_CONFIG_INVALID'));
      setConfirm(null);
      return;
    }
    key.current.value = secret.current.value = '';
    void run(method, { config: draft, credentials });
  }
  function button(label, onClick, kind = 'secondary') {
    return h('button', { type: 'button', className: 'dim-deliveryButton', 'data-kind': kind, disabled: busy, onClick }, label);
  }
  function field(name, label, ref) {
    const props = { name, id: `${id}-${name}`, className: 'dim-globalTtlInput', disabled: busy || !!confirm,
      style: { width: '100%', minWidth: 0 }, autoComplete: 'off', spellCheck: false };
    if (!ref) Object.assign(props, { value: draft[name], onChange: event => {
      setDraft({ ...draft, [name]: event.target.value }); setNotice(null); setError(null);
    } });
    return h('div', { key: name, className: 'dim-imageSettingsField' }, h('label', { htmlFor: props.id }, label),
      name === 'provider' ? h('select', props, ...['OSS', 'COS', 'S3', 'MinIO'].map(item =>
        h('option', { key: item, value: item.toLowerCase() }, item))) :
        h('input', { ...props, type: ref ? 'password' : 'text', ref }));
  }
  const runtime = status?.runtime;
  return h('section', { className: 'dim-globalSection', 'aria-busy': busy },
    h('h3', null, '文档存储'),
    status?.phase === 'failed' && h('p', { role: 'alert' }, '存储启动失败，业务已暂停。'),
    status?.locked && h('p', null, '存储忙，请稍后刷新状态。'),
    status?.lastError && h('p', null, errors.get(status.lastError) ?? '操作失败，请检查配置和权限并刷新状态。', ' ', status.lastError, ' ', status.failedFile),
    status?.lastWrite && h('p', null, '最近成功写入', ' ', status.lastWrite),
    status && status.phase !== 'failed' && !status.locked && h('p', null, status.config ? Object.values(status.config).join(' · ') : '当前使用本地存储。'),
    runtime && h('p', null, runtime.ready ? 'OpenDAL 0.50.0 已就绪。' : 'OpenDAL 0.50.0 不可用。'),
    runtime?.preinstalled && h('p', null, '预装目录只读，请在部署环境修复。'),
    status?.deployed && h('p', null, '配置由部署环境注入，只读。'),
    h('div', { className: 'dim-imageSettingsActions' }, button('刷新状态', () => run('status')),
      status?.phase === 'failed' && !status.locked && button('重试存储连接', () => run('retryStorage')),
      runtime && !status.locked && !runtime.preinstalled && !status.deployed && button(runtime.ready ? '修复 OpenDAL' : '安装 OpenDAL', () => run('install'))),
    runtime?.ready && !status.locked && !status.deployed && h(React.Fragment, null,
      h('p', null, '仅支持单活。切换前请暂停业务，每次提交后需重新输入凭据。'),
      h('div', { className: 'dim-imageSettingsFields' }, ...Object.entries(fields).map(([name, label]) => field(name, label)),
        field('accessKeyId', 'Access Key ID / SecretId', key), field('secretAccessKey', 'Secret Access Key / SecretKey', secret)),
      confirm ? h('div', { role: 'alertdialog', 'aria-label': '文档存储' },
        h('p', null, confirm === 'attach' ? '使用目标已有数据，不复制当前数据。' : '复制并校验当前文档后切换到目标。'),
        h('p', null, Object.values(draft).join(' · ')),
        button('取消', () => setConfirm(null)), button(confirm === 'attach' ? '确认接入' : '确认迁移', () => submit(confirm), 'danger')) :
        h('div', { className: 'dim-imageSettingsActions', style: { flexWrap: 'wrap' } },
          button('测试连接', () => submit('probe')), button('迁移到远程', () => setConfirm('migrate'), 'primary'),
          button('接入已有目标', () => setConfirm('attach')))),
    busy && h('p', { role: 'status' }, '处理中…'),
    notice && h('p', { role: 'status' }, notice),
    error && h('p', { role: 'alert', className: 'dim-globalInline', 'data-tone': 'error' }, error));
}
