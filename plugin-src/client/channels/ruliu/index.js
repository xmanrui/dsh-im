import { ConnectionError, normalizeConnectionError } from '../../connection-error.js';
import * as React from 'react';
import { RuliuLogoGlyph } from '../../channel-logos.js';
import { createTokenChannelSettings } from '../shared/token-channel.js';
import { RULIU_ENDPOINTS, ruliuClientApi, unwrapRpcResult } from './api.js';
import { installRuliuStyles } from './styles.js';
import { h, localizeText } from '../../i18n.js';

const Button = React.forwardRef(function Button(
  { children, kind = 'secondary', className = '', ...props },
  ref,
) {
  return h('button', {
    ...props,
    ref,
    type: 'button',
    className: `ddt-button ${className}`.trim(),
    'data-kind': kind,
  }, children);
});

function Field({ label, value, onChange, placeholder, busy, required = false, type = 'text' }) {
  return h('label', { className: 'dim-credentialField' },
    h('span', null, label),
    h('input', {
      value,
      onChange: (event) => onChange(event.target.value),
      placeholder,
      type,
      autoCapitalize: 'none',
      autoCorrect: 'off',
      spellCheck: false,
      autoComplete: 'off',
      disabled: busy,
      required,
    }));
}

function RuliuCredentialPanel({ busy, error, onSubmit, onCancel }) {
  const [appKey, setAppKey] = React.useState('');
  const [appSecret, setAppSecret] = React.useState('');
  const [agentId, setAgentId] = React.useState('');
  const [checkToken, setCheckToken] = React.useState('');
  const [aesKey, setAesKey] = React.useState('');
  const [apiHost, setApiHost] = React.useState('');
  const headingId = React.useId();
  const formRef = React.useRef(null);

  const submit = (event) => {
    event.preventDefault();
    if (busy) return;
    void onSubmit?.({
      token: JSON.stringify({
        appKey: appKey.trim(),
        appSecret: appSecret.trim(),
        agentId: agentId.trim() || undefined,
        checkToken: checkToken.trim(),
        encodingAESKey: aesKey.trim(),
        apiHost: apiHost.trim() || undefined,
      }),
    });
  };

  return h('section', {
    className: 'ddt-card dim-surfaceCard dim-credentialPanel',
    'aria-labelledby': headingId,
  },
  h('h3', { id: headingId, className: 'dim-credentialTitle' },
    localizeText('接入百度如流机器人')),
  h('p', { className: 'dim-ruliuHint' },
    localizeText('在如流开放平台创建企业机器人（不要勾选“开通官方智能体”），复制 AppKey 与 AppSecret；在“开放配置 → 回调配置 → 接收消息服务器”取得 Check Token 与 EncodingAESKey，并将回调方式设为地址回调。')),
  h('form', { ref: formRef, className: 'dim-credentialForm', onSubmit: submit },
    h(Field, { label: 'AppKey', value: appKey, onChange: setAppKey, placeholder: '如流开放平台应用凭证 AppKey', busy, required: true }),
    h(Field, { label: 'AppSecret', value: appSecret, onChange: setAppSecret, placeholder: '如流开放平台应用凭证 AppSecret', busy, required: true, type: 'password' }),
    h(Field, { label: 'Check Token', value: checkToken, onChange: setCheckToken, placeholder: '“接收消息服务器”页面的 Token', busy, required: true, type: 'password' }),
    h(Field, { label: 'EncodingAESKey', value: aesKey, onChange: setAesKey, placeholder: '同一页面里的 EncodingAESKey（通常 22 位）', busy, required: true, type: 'password' }),
    h(Field, { label: 'Agent ID（可选）', value: agentId, onChange: setAgentId, placeholder: '只填数字，可留空', busy }),
    h(Field, { label: 'API 地址（可选）', value: apiHost, onChange: setApiHost, placeholder: '留空使用 https://api.im.baidu.com', busy }),
    error ? h('div', { className: 'ddt-inlineError dim-inlineError', role: 'alert', style: { gridColumn: '1 / -1' } },
      h(ConnectionError, { error })) : null,
    h('div', { className: 'ddt-actions dim-viewActions', style: { gridColumn: '1 / -1' } },
      h(Button, { kind: 'primary', onClick: () => formRef.current?.requestSubmit(), disabled: busy },
        busy ? localizeText('正在绑定…') : localizeText('保存并连接')),
      h(Button, { kind: 'quiet', onClick: onCancel, disabled: busy }, localizeText('取消')))));
}

function RuliuAccountSettings({ account, busy, rpcCall, endpoints, onChanged }) {
  const [registering, setRegistering] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [message, setMessage] = React.useState(null);
  const [error, setError] = React.useState(null);
  const callbackUrl = account.callbackUrl || '';

  if (account.transport === 'websocket') {
    return h('section', { className: 'dim-accountSettings dim-ruliuSettings' },
      h('p', { className: 'dim-ruliuHint' },
        localizeText('当前通过如流长连接接收消息，无需配置回调地址。')));
  }

  const copy = async () => {
    if (!callbackUrl) return;
    try {
      await globalThis.navigator?.clipboard?.writeText(callbackUrl);
      setCopied(true);
      globalThis.setTimeout?.(() => setCopied(false), 2_000);
    } catch {
      setError({ code: 'ruliu-copy-failed', message: localizeText('无法复制到剪贴板，请手动选择并复制。') });
    }
  };

  const register = async () => {
    setRegistering(true);
    setMessage(null);
    setError(null);
    try {
      const result = await rpcCall(endpoints.registerCallback, { botId: account.botId });
      unwrapRpcResult(result);
      setMessage(localizeText('已注册回调到如流。'));
      onChanged?.();
    } catch (failure) {
      setError(normalizeConnectionError(failure));
    } finally {
      setRegistering(false);
    }
  };

  return h('section', { className: 'dim-accountSettings dim-ruliuSettings' },
    h('div', { className: 'dim-ruliuCallbackBox' },
      h('strong', null, localizeText('如流回调地址')),
      h('div', { className: 'dim-ruliuCallbackRow' },
        h('input', {
          readOnly: true,
          value: callbackUrl || localizeText('尚未推导回调地址，请在 profile 配置 ruliu.callbackBaseUrl。'),
          'aria-label': localizeText('如流回调地址'),
        }),
        h(Button, { onClick: copy, disabled: !callbackUrl }, copied ? localizeText('已复制') : localizeText('复制')))),
    h('p', { className: 'dim-ruliuHint' },
      localizeText('在如流开放平台机器人后台将回调方式设为地址回调，填入这个地址，并填写与接入时相同的 Check Token 与 EncodingAESKey；插件也会在连接时自动尝试注册回调。')),
    h('div', { className: 'ddt-actions dim-viewActions' },
      h(Button, {
        onClick: register,
        disabled: busy || registering || !account.connected,
      }, registering ? localizeText('正在注册…') : localizeText('注册回调到如流'))),
    error ? h(ConnectionError, { error }) : null,
    message ? h('div', { className: 'ddt-summary dim-cardFeedback', role: 'status' }, message) : null);
}

const channel = createTokenChannelSettings({
  channel: '如流',
  endpoints: RULIU_ENDPOINTS,
  api: ruliuClientApi,
  LogoGlyph: RuliuLogoGlyph,
  installStyles: installRuliuStyles,
  pageClass: 'dim-ruliuPage',
  avatarClass: 'dim-avatarRuliu',
  connectionLabel: ' 开放平台连接',
  tokenPlaceholder: '',
  emptyTitle: '接入百度如流',
  emptyDescription: '在如流开放平台创建企业机器人，获取 AppKey、AppSecret 以及回调配置的 Check Token 和 EncodingAESKey。',
  platformLabel: '如流开放平台',
  credentialPayload: (values) => ({ token: values?.token }),
  CredentialPanel: RuliuCredentialPanel,
  credentialAriaLabel: '配置如流机器人',
  credentialOpenLabel: '手动接入',
  credentialCloseLabel: '收起凭据',
  credentialNoun: '如流应用凭证',
  emptyActionLabel: '填写应用凭证',
  AccountSettings: RuliuAccountSettings,
});

export const RuliuSettingsTab = channel.SettingsTab;
export const RuliuAccountCard = channel.AccountCard;
