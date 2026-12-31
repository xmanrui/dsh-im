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
        setNotice('连接成功');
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
      setEditor(null);
      if (phase === 'restart') setNotice('已切换，请重启 Host 后再恢复业务。');
      else if (method === 'migrate' && phase === 'ready') setNotice('迁移完成，新存储已生效。');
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
  const [editor, setEditor] = React.useState(null);
  React.useEffect(() => {
    void run('status');
    return () => { active.current?.abort(); active.current = null; };
  }, [run]);
  function clearKeys() {
    if (key.current) key.current.value = '';
    if (secret.current) secret.current.value = '';
  }
  function edit(mode) {
    clearKeys();
    setDraft(status.config ?? empty);
    setError(null);
    setNotice(null);
    setEditor(mode);
  }
  const [preview, setPreview] = React.useState(null);
  async function inspect() {
    if (active.current) return;
    const credentials = { accessKeyId: key.current.value, secretAccessKey: secret.current.value };
    setError(null);
    setNotice(null);
    if (![...Object.values(draft), ...Object.values(credentials)].every(value => value.trim())) {
      setError(errors.get('STORAGE_CONFIG_INVALID'));
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const result = await rpcCall('inspect', { config: draft, credentials }, controller.signal);
      if (active.current !== controller) return;
      if (!result?.ok || !Object.hasOwn(descriptions, result.value?.kind)) throw result?.error;
      setPreview(result.value);
    } catch (cause) {
      if (active.current === controller) setError(errors.get(cause?.code) ?? '检测失败，请检查存储地址、网络和读取权限。');
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  function submit(method) {
    if (active.current) return;
    const credentials = { accessKeyId: key.current.value, secretAccessKey: secret.current.value };
    if (![...Object.values(draft), ...Object.values(credentials)].every(value => value.trim())) {
      setError(errors.get('STORAGE_CONFIG_INVALID'));
      setConfirm(null);
      return;
    }
    if (method !== 'probe') { clearKeys(); setPreview(null); setEditor(null); }
    void run(method, { config: draft, credentials });
  }
  function button(label, onClick, kind = 'secondary') {
    return h('button', { type: 'button', className: 'dim-deliveryButton', 'data-kind': kind, disabled: busy, onClick }, label);
  }
  function field(name, label, ref) {
    const props = { name, id: `${id}-${name}`, className: 'dim-globalTtlInput', disabled: busy || !!confirm,
      style: { width: '100%', minWidth: 0, boxSizing: 'border-box' }, autoComplete: 'off', spellCheck: false };
    props.onChange = event => {
      setNotice(null); setError(null);
      if (ref) return;
      if (draft[name] !== event.target.value) clearKeys();
      setDraft({ ...draft, [name]: event.target.value });
    };
    if (!ref) props.value = draft[name];
    return h('div', { key: name, style: { display: 'grid', gap: 6, minWidth: 0, gridColumn: name === 'endpoint' ? '1 / -1' : undefined } }, h('label', { htmlFor: props.id }, label),
      name === 'provider' ? h('select', props, ...['OSS', 'COS', 'S3', 'MinIO'].map(item =>
        h('option', { key: item, value: item.toLowerCase() }, item))) :
        h('input', { ...props, type: ref ? 'password' : 'text', ref }));
  }
  const descriptions = {
    empty: '目标前缀为空。', existing: '检测到有效的 DSH-IM 数据。',
    unknown: '存在无法识别的文件，请使用独立的空前缀。',
    current: '正在使用此存储。如需更新密钥，请更换凭据。',
    offline: '当前存储不可用，请先恢复连接或选择已有数据。',
    resume: '上次迁移未完成，已核对原数据，可以继续。',
    incomplete: '无法安全续传，请检查原存储或更换空前缀。',
  };
  const locationText = target => `${target.provider.toUpperCase()} · ${target.bucket}/${target.prefix} · ${target.region} · ${target.endpoint}`;
  const canCopy = preview?.kind === 'empty' || preview?.kind === 'resume';
  const runtime = status?.runtime;
  const current = status?.config;
  const editable = runtime?.ready && !status.locked && !status.deployed && status.phase !== 'restart';
  const rotate = editor === 'keys';
  const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 };
  const panel = { display: 'grid', gap: 16, padding: 16, border: '1px solid color-mix(in srgb, currentColor 14%, transparent)', borderRadius: 12, minWidth: 0 };
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 175px),1fr))', gap: 14 };
  const labels = { provider: '服务商', bucket: '存储桶', region: '地域', prefix: '存储前缀', endpoint: '服务地址' };
  const provider = { cos: '腾讯云 COS', oss: '阿里云 OSS', minio: 'MinIO', s3: 'S3' };
  const actions = (...children) => h('div', { style: { ...row, justifyContent: 'flex-start' } }, ...children);
  const info = (label, value) => h('div', { style: { display: 'grid', gap: 4, overflowWrap: 'anywhere' } },
    h('small', { style: { opacity: 0.68 } }, label), h('span', null, value));
  return h('section', { className: 'dim-globalSection', 'aria-busy': busy, style: { display: 'grid', gap: 14, gridTemplateColumns: 'minmax(0,1fr)' } },
    h('div', { style: row }, h('h3', { style: { margin: 0 } }, '文档存储'), !editor && !confirm && button('刷新状态', () => run('status'))),
    status?.phase === 'failed' && h('p', { role: 'alert' }, '存储启动失败，业务已暂停。'),
    status?.locked && h('p', null, '存储忙，请稍后刷新状态。'),
    status?.lastError && h('p', null, errors.get(status.lastError) ?? '操作失败，请检查配置和权限并刷新状态。', ' ', status.lastError, ' ', status.failedFile),
    status?.phase === 'failed' && !status.locked && button('重试存储连接', () => run('retryStorage')),
    current && h('div', { style: panel },
      h('div', { style: row }, h('strong', null, provider[current.provider]),
        status.phase === 'ready' && h('span', { style: { background: 'color-mix(in srgb, #14b87d 15%, transparent)', padding: '4px 10px', borderRadius: 99 } }, '已就绪')),
      h('div', { style: grid }, info(labels.bucket, current.bucket), info(labels.region, current.region), info(labels.prefix, current.prefix),
        status.lastWrite && info('最近成功写入', new Date(status.lastWrite).toLocaleString())),
      info(labels.endpoint, current.endpoint),
      h('div', { style: row }, info('访问凭据', '••••••••'), editable && !editor && button('更换凭据', () => edit('keys'))),
      !editor && actions(status.phase === 'ready' && !status.locked && button('测试连接', () => run('probe'), 'primary'),
        editable && button('切换存储', () => edit('target')))),
    status && !current && status.phase !== 'failed' && h('p', null, '当前使用本地存储。'),
    status?.deployed && h('p', null, '配置由部署环境注入，只读。'),
    runtime && !editor && !preview && h('div', { style: row }, h('small', null, runtime.ready ? 'OpenDAL 0.50.0 已就绪。' : 'OpenDAL 0.50.0 不可用。'),
      runtime.preinstalled && h('small', null, '预装目录只读，请在部署环境修复。'),
      !status.locked && !runtime.preinstalled && !status.deployed && button(runtime.ready ? '修复 OpenDAL' : '安装 OpenDAL', () => run('install'))),
    editable && (!current || editor) && h('div', { style: panel },
      h('strong', null, rotate ? '更换凭据' : '切换存储'),
      h('div', { hidden: !!preview || !!confirm }, h('div', { style: grid },
        ...(!rotate ? ['provider','region','endpoint','bucket','prefix'].map(name => field(name, labels[name])) : []),
        field('accessKeyId', 'Access Key ID / SecretId', key), field('secretAccessKey', 'Secret Access Key / SecretKey', secret))),
      (preview || confirm) && h('div', { style: grid }, info('当前存储', current ? locationText(current) : '当前使用本地存储。'), info('目标存储', locationText(draft))),
      preview && h('div', { role: 'status' }, h('strong', null, descriptions[preview.kind]),
        Number.isInteger(preview.documents) && info('已校验文档数', preview.documents)),
      (preview?.kind === 'existing' || rotate && confirm) && h('p', null, rotate ? '凭据更新后请重启 Host。' : '保留原数据，不复制或合并。重启 Host 后使用目标数据。迁移请改用空前缀。'),
      canCopy && h('p', null, '复制并校验当前数据，保留原数据，成功后立即生效。'),
      confirm ? h('div', { role: 'alertdialog', 'aria-label': '文档存储' },
        actions(button('取消', () => setConfirm(null)), button(confirm === 'attach' ? '确认接入' : '确认迁移', () => submit(confirm), 'danger'))) :
        preview ? actions(button('上一步', () => setPreview(null)),
          canCopy && button(preview.kind === 'resume' ? '继续迁移' : '迁移当前数据', () => setConfirm('migrate'), 'primary'),
          preview.kind === 'existing' && button('使用已有数据', () => setConfirm('attach'), 'primary'),
          preview.kind === 'current' && button('更换凭据', () => { setPreview(null); edit('keys'); })) :
        actions(rotate ? button('测试连接', () => submit('probe')) : button('检测目标存储', inspect, 'primary'),
          rotate && button('保存凭据', () => setConfirm('attach')), current && button('取消', () => edit(null))),
      h('small', null, '仅支持单活。切换前请暂停业务。')),
    !editor && !preview && h('details', null, h('summary', { style: { cursor: 'pointer' } }, '如何迁移或恢复数据？'),
      h('p', null, '迁移请选择空前缀。恢复已有数据请选择原前缀，重启后生效。')),
    busy && h('p', { role: 'status' }, '处理中…'),
    notice && h('p', { role: 'status' }, notice),
    error && h('p', { role: 'alert', className: 'dim-globalInline', 'data-tone': 'error' }, error));
}
