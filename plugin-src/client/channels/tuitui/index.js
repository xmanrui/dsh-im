import { ConnectionError } from '../../connection-error.js';
import * as React from 'react';

import { TuituiLogoGlyph } from '../../channel-logos.js';
import { h } from '../../i18n.js';
import { createTokenChannelSettings } from '../shared/token-channel.js';
import { TUITUI_ENDPOINTS, tuituiClientApi } from './api.js';
import { installTuituiStyles } from './styles.js';

export function TuituiCredentialPanel({ busy, error, onSubmit, onCancel }) {
  const [appId, setAppId] = React.useState('');
  const [appSecret, setAppSecret] = React.useState('');
  const headingId = React.useId();

  const submit = (event) => {
    event.preventDefault();
    const normalizedAppId = appId.trim();
    const normalizedSecret = appSecret.trim();
    if (!normalizedAppId || !normalizedSecret || busy) return;
    void onSubmit?.({ appId: normalizedAppId, appSecret: normalizedSecret });
  };

  return h('section', {
    className: 'ddt-card dim-surfaceCard dim-credentialPanel dsl-setup',
    'aria-labelledby': headingId,
  },
  h('h3', { id: headingId, className: 'dim-credentialTitle' }, '接入推推机器人'),
  h('form', { className: 'dim-credentialForm dim-credentialFormSingle', onSubmit: submit },
    h('div', { className: 'dsl-fields' },
      h('label', { className: 'dim-credentialField' },
        h('span', null, 'App ID'),
        h('input', {
          type: 'text',
          value: appId,
          onChange: (event) => setAppId(event.target.value),
          autoCapitalize: 'none',
          autoCorrect: 'off',
          spellCheck: false,
          autoComplete: 'off',
          maxLength: 512,
          disabled: busy,
          required: true,
        })),
      h('label', { className: 'dim-credentialField' },
        h('span', null, 'App Secret'),
        h('input', {
          type: 'password',
          value: appSecret,
          onChange: (event) => setAppSecret(event.target.value),
          autoCapitalize: 'none',
          autoCorrect: 'off',
          spellCheck: false,
          autoComplete: 'new-password',
          maxLength: 4_096,
          disabled: busy,
          required: true,
        })),
      h('p', { className: 'dsl-tokenHint' }, 'App Secret 只保存在本机 Harness Host，不会写入配置文件。')),
    error ? h(ConnectionError, { error: error }) : null,
    h('div', { className: 'ddt-actions dim-viewActions dim-credentialActions' },
      h('button', {
        type: 'submit',
        className: 'ddt-button',
        'data-kind': 'primary',
        disabled: busy || !appId.trim() || !appSecret.trim(),
      }, busy ? '正在验证并连接…' : '验证并连接'),
      h('button', {
        type: 'button',
        className: 'ddt-button',
        onClick: onCancel,
        disabled: busy,
      }, '取消'))));
}

export function AgentReportSettings({ account, busy, onSave }) {
  const checked = account.agentReport === true;
  const [saving, setSaving] = React.useState(false);
  const commit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await onSave?.({ enabled: !checked });
    } catch {
      // The shared settings page already renders the operation error.
    } finally {
      setSaving(false);
    }
  };
  return h('div', { className: 'dim-accountSettings' },
    h('h4', { className: 'dim-accountSettingsTitle' }, '会话行为'),
    h('label', { className: 'dim-accountSettingsRow' },
      h('span', { className: 'dim-accountSettingsText' },
        h('span', { className: 'dim-accountSettingsLabel' }, 'Agent 步骤上报'),
        h('span', { className: 'dim-accountSettingsHelp' },
          '把工具调用与输出作为步骤同步到推推会话；默认关闭，不上报模型输入与用量')),
      h('input', {
        type: 'checkbox',
        className: 'dim-accountSettingsSwitch',
        checked,
        disabled: Boolean(busy) || saving,
        onChange: () => { void commit(); },
      })));
}

const channel = createTokenChannelSettings({
  channel: 'Tuitui',
  endpoints: TUITUI_ENDPOINTS,
  api: tuituiClientApi,
  LogoGlyph: TuituiLogoGlyph,
  installStyles: installTuituiStyles,
  pageClass: 'dtt-page',
  avatarClass: 'dtt-avatar',
  connectionLabel: 'WebSocket 长连接',
  emptyTitle: '接入推推机器人',
  emptyDescription: '填写推推机器人 App ID 与 App Secret，建立本地 WebSocket 长连接；默认不开放任何访问。',
  platformLabel: '推推',
  CredentialPanel: TuituiCredentialPanel,
  credentialPayload: ({ appId, appSecret }) => ({ appId, appSecret }),
  credentialAriaLabel: '使用 App ID 和 App Secret 接入推推机器人',
  credentialOpenLabel: '接入机器人',
  credentialCloseLabel: '收起接入',
  credentialNoun: 'App ID 与 App Secret',
  emptyActionLabel: '开始接入',
  AccountSettings: AgentReportSettings,
  accountSettingsEndpoint: 'bot.agent-report.set',
});

export const TuituiSettingsTab = channel.SettingsTab;
export const TuituiAccountCard = channel.AccountCard;
