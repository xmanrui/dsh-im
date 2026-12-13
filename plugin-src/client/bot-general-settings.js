import * as React from 'react';
import { h } from './i18n.js';
import { SET_MESSAGE_MODE_ENDPOINT, normalizeBusyMessageMode } from '../../src/channels/shared/message-mode.mjs';
import { normalizeFeishuStepCardPanels } from '../../src/channels/feishu/step-push-mode.mjs';
import { normalizeQqVoiceSettings, QQ_VOICE_MAX_SECONDS, SET_QQ_VOICE_ENDPOINT } from '../../src/channels/qq/voice-settings.mjs';
import {
  normalizeReplyContent,
  SET_REPLY_CONTENT_ENDPOINT,
} from '../../src/channels/shared/reply-content.mjs';
import { FEISHU_ENDPOINTS } from './channels/feishu/api.js';
import { DINGTALK_ENDPOINTS } from './channels/dingtalk/api.js';

/** The three switches every channel shares, in the order they are shown. */
const REPLY_CONTENT_ROWS = Object.freeze([
  ['narration', '过程正文', '正在执行时助手的说明文字'],
  ['tools', '工具步骤', '工具调用、结果与失败提示'],
  ['thinking', '思考过程', '模型的推理过程（渠道支持时）'],
]);

function settingsFromResult(result, botId) {
  if (result?.ok !== true) throw new Error(result?.error?.message || '无法读取通用设置，请稍后重试。');
  const bot = result.value?.bots?.find((entry) => entry.botId === botId);
  if (!bot) throw new Error('找不到要修改的机器人。');
  return {
    busyMessageMode: normalizeBusyMessageMode(bot.busyMessageMode),
    streamingCard: bot.streamingCard !== false,
    stepCardPanels: normalizeFeishuStepCardPanels(bot.stepCardPanels),
    replyContent: normalizeReplyContent(bot.replyContent),
    voice: normalizeQqVoiceSettings(bot.voice),
  };
}

const SAVE_ENDPOINTS = Object.freeze({
  busyMessageMode: SET_MESSAGE_MODE_ENDPOINT,
  stepCardPanels: FEISHU_ENDPOINTS.setStepCardPanels,
  streamingCard: DINGTALK_ENDPOINTS.setStreamingCard,
  replyContent: SET_REPLY_CONTENT_ENDPOINT,
  voice: SET_QQ_VOICE_ENDPOINT,
});

function QqVoiceSettings({ id, voice, disabled, save }) {
  const durations = new Set([5, 15, 30, QQ_VOICE_MAX_SECONDS, voice.maxSeconds]);
  return h(React.Fragment, null,
    h('div', { className: 'dim-botGeneralRow dim-botGeneralPanelRow' },
      h('div', { className: 'dim-botGeneralText' },
        h('label', { className: 'dim-botGeneralTitle', htmlFor: id }, 'QQ 语音气泡'),
        h('p', { className: 'dim-botGeneralHelp', id: `${id}-description` },
          '将短音频作为语音发送。超时长或无法转换时发送原文件。')),
      h('div', { className: 'dim-botGeneralControl' },
        h('input', {
          id, type: 'checkbox', role: 'switch', className: 'dim-contextSwitch',
          checked: voice.enabled, disabled, 'aria-label': 'QQ 语音气泡', 'aria-describedby': `${id}-description`,
          onChange: (event) => void save('voice', { ...voice, enabled: event.target.checked }),
        }))),
    voice.enabled ? h('div', { className: 'dim-botGeneralRow dim-botGeneralPanelRow' },
      h('label', { className: 'dim-botGeneralTitle', htmlFor: `${id}-limit` }, '语音时长上限（秒）'),
      h('div', { className: 'dim-botGeneralControl' },
        h('select', {
          id: `${id}-limit`, value: voice.maxSeconds, disabled, 'aria-label': '语音时长上限（秒）',
          onChange: (event) => void save('voice', { ...voice, maxSeconds: Number(event.target.value) }),
        }, ...[...durations].sort((a, b) => a - b).map((value) => h('option', { key: value, value }, String(value)))),
        h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })))) : null);
}

export function BotGeneralSettingsPage({ channel, account, rpcCall }) {
  const modeId = React.useId();
  const [settings, setSettings] = React.useState(() => ({
    busyMessageMode: 'queue',
    streamingCard: true,
    stepCardPanels: normalizeFeishuStepCardPanels(),
    replyContent: normalizeReplyContent(),
    voice: normalizeQqVoiceSettings(),
  }));
  const [savedSettings, setSavedSettings] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState(null);
  const mounted = React.useRef(false);
  const inFlight = React.useRef(false);
  const mode = settings.busyMessageMode;

  const load = React.useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const value = settingsFromResult(await rpcCall('connection.status', {}), account.botId);
      if (!mounted.current) return;
      setSettings(value);
      setSavedSettings(value);
    } catch (error) {
      if (mounted.current) setFeedback(error.message);
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [account.botId, rpcCall]);

  React.useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const save = async (field, value) => {
    if (inFlight.current || savedSettings === null || value === savedSettings[field]) return;
    inFlight.current = true;
    setSettings({ ...settings, [field]: value });
    setBusy(true);
    setFeedback(null);
    try {
      const saved = settingsFromResult(await rpcCall(SAVE_ENDPOINTS[field], {
        botId: account.botId, [field]: value,
      }), account.botId);
      if (!mounted.current) return;
      setSettings(saved);
      setSavedSettings(saved);
    } catch (error) {
      if (mounted.current) {
        setSettings(savedSettings);
        setFeedback(error.message);
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const selectRow = (id, label, help, value, onChange, ...options) => h('div', { className: 'dim-botGeneralRow' },
    h('div', { className: 'dim-botGeneralText' },
      h('label', { className: 'dim-botGeneralTitle', htmlFor: id }, label),
      h('p', { className: 'dim-botGeneralHelp', id: `${id}-description` }, help)),
    h('div', { className: 'dim-botGeneralControl' },
      h('select', {
        id, value, disabled: busy || savedSettings === null,
        'aria-label': label, 'aria-describedby': `${id}-description`,
        onChange: (event) => void onChange(event.target.value),
      }, ...options),
      h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))));

  return h('section', { className: 'dim-botGeneralSettings', 'aria-label': '机器人通用设置', 'aria-busy': busy },
    h('div', { className: 'dim-botGeneralList' },
      selectRow(modeId, '消息处理方式',
        mode === 'queue' ? '当前任务结束后处理新消息' : '将新消息补充到当前任务',
        mode, (value) => save('busyMessageMode', value),
        h('option', { value: 'queue' }, '排队'),
        h('option', { value: 'steer' }, '插话')),
      channel === 'dingtalk' ? selectRow(`${modeId}-card`, '回复格式',
        '提问或审批后的回答始终以纯文本单独发送。',
        settings.streamingCard ? 'card' : 'text', (value) => save('streamingCard', value === 'card'),
        h('option', { value: 'card' }, '流式卡片'),
        h('option', { value: 'text' }, '纯文本')) : null,
      h('div', { className: 'dim-botGeneralRow dim-botGeneralPanelRow' },
        h('div', { className: 'dim-botGeneralText' },
          h('label', { className: 'dim-botGeneralTitle', htmlFor: `${modeId}-reply-content` }, '投递内容'),
          h('p', {
            className: 'dim-botGeneralHelp',
            id: `${modeId}-reply-content-description`,
          }, '最终回答始终发送；关闭的项不再推送。'))),
      ...REPLY_CONTENT_ROWS.map(([field, label, help]) => h('div', {
        key: field, className: 'dim-botGeneralRow dim-botGeneralPanelRow',
      },
      h('div', { className: 'dim-botGeneralText' },
        h('label', { className: 'dim-botGeneralTitle', htmlFor: `${modeId}-${field}` }, label),
        h('p', { className: 'dim-botGeneralHelp' }, help)),
      h('div', { className: 'dim-botGeneralControl' },
        h('input', {
          id: `${modeId}-${field}`, type: 'checkbox', role: 'switch', className: 'dim-contextSwitch',
          checked: settings.replyContent[field], disabled: busy || savedSettings === null,
          'aria-label': label, 'aria-describedby': `${modeId}-reply-content-description`,
          onChange: (event) => void save('replyContent', {
            ...settings.replyContent, [field]: event.target.checked,
          }),
        })))),
      channel === 'qq' ? h(QqVoiceSettings, {
        id: `${modeId}-voice`, voice: settings.voice, disabled: busy || savedSettings === null, save,
      }) : null,
      channel === 'feishu' ? [
        ['thinkingExpanded', '展开思考过程'],
        ['toolsExpanded', '展开工具摘要'],
      ].map(([field, label]) => h('div', { key: field, className: 'dim-botGeneralRow dim-botGeneralPanelRow' },
        h('label', { className: 'dim-botGeneralTitle', htmlFor: `${modeId}-${field}` }, label),
        h('div', { className: 'dim-botGeneralControl' },
          h('input', {
            id: `${modeId}-${field}`, type: 'checkbox', role: 'switch', className: 'dim-contextSwitch',
            checked: settings.stepCardPanels[field], disabled: busy || savedSettings === null,
            'aria-label': label, 'aria-describedby': `${modeId}-panels-description`,
            onChange: (event) => void save('stepCardPanels', {
              ...settings.stepCardPanels, [field]: event.target.checked,
            }),
          })))) : null),
    channel === 'feishu' ? h('p', { className: 'dim-botGeneralHelp dim-botGeneralPanelHelp', id: `${modeId}-panels-description` },
      '仅对实时过程卡生效，任务结束后自动收起。') : null,
    feedback ? h('p', {
      className: 'dim-accessFeedback', 'data-tone': 'error', role: 'alert',
    }, feedback) : null,
    savedSettings === null && !busy ? h('div', { className: 'dim-botGeneralActions' },
      h('button', {
        type: 'button', className: 'dim-deliveryButton', onClick: () => void load(),
      }, '重新读取')) : null);
}
