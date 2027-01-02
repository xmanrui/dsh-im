import * as React from 'react';

import {
  DEFAULT_DELIVERY_SYNC_SETTINGS,
  normalizeDeliverySyncIcon,
  normalizeDeliverySyncSettings,
  validProgressIntervalMinutes,
} from '../../src/channels/shared/delivery-sync-settings.mjs';
import { h } from './i18n.js';
import {
  DELIVERY_SYNC_SETTINGS_ENDPOINTS,
  readDeliverySyncSettings,
  unwrapDeliverySyncResult,
} from './delivery-sync-rpc.js';

export { DELIVERY_SYNC_SETTINGS_ENDPOINTS, DELIVERY_SYNC_SETTINGS_RPC_CHANNEL } from './delivery-sync-rpc.js';

/**
 * Delivery-sync settings: which turns the chat mirrors even though they did not
 * start in the chat (a turn typed in the Web GUI, a turn started by a schedule
 * reminder or a subagent notice), the two prefix icons, and the language the
 * plugin's own chat messages are written in.
 */

/** The languages the plugin ships chat-message dictionaries for, plus "follow DSH". */
export const MESSAGE_LANGUAGE_OPTIONS = Object.freeze([
  { value: 'auto', label: '跟随 DSH 界面语言' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
  { value: 'ru', label: 'Русский' },
]);

/**
 * The select shows the pinned language only while it is actually in force: a
 * snapshot resolved by the operator's `language` option keeps reporting its own
 * source, and the page must not claim that selection came from here.
 */
export function messageLanguageFromSnapshot(snapshot) {
  if (snapshot?.source !== 'explicit') return 'auto';
  const language = snapshot.language;
  return MESSAGE_LANGUAGE_OPTIONS.some((option) => option.value === language) ? language : 'auto';
}

export function DeliverySyncSettings({ rpcCall, languageRpcCall = null }) {
  const [values, setValues] = React.useState(DEFAULT_DELIVERY_SYNC_SETTINGS);
  const [language, setLanguage] = React.useState('auto');
  const [savedLanguage, setSavedLanguage] = React.useState('auto');
  const [phase, setPhase] = React.useState('loading');
  const [error, setError] = React.useState(null);
  const [saved, setSaved] = React.useState(false);
  const mounted = React.useRef(false);
  const busy = React.useRef(false);
  const id = React.useId();
  const languageAvailable = typeof languageRpcCall === 'function';

  const load = React.useCallback(async (signal) => {
    setPhase('loading');
    setError(null);
    setSaved(false);
    try {
      const settings = await readDeliverySyncSettings(rpcCall, signal);
      const snapshot = languageAvailable
        ? unwrapDeliverySyncResult(await languageRpcCall(DELIVERY_SYNC_SETTINGS_ENDPOINTS.getLanguage, {}, signal))
        : null;
      if (signal?.aborted || !mounted.current) return;
      setValues(settings);
      const current = messageLanguageFromSnapshot(snapshot);
      setLanguage(current);
      setSavedLanguage(current);
      setPhase('ready');
    } catch (caught) {
      if (signal?.aborted || !mounted.current) return;
      setError(caught.message || '无法读取或保存会话同步设置，请稍后重试。');
      setPhase('error');
    }
  }, [languageAvailable, languageRpcCall, rpcCall]);

  React.useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(controller.signal);
    return () => { mounted.current = false; controller.abort(); };
  }, [load]);

  const edit = (patch) => {
    setValues((current) => ({ ...current, ...patch }));
    setSaved(false);
    setError(null);
  };

  const save = async (event) => {
    event.preventDefault();
    if (busy.current || phase !== 'ready') return;
    const progressIntervalMinutes = Number(values.progressIntervalMinutes);
    if (!validProgressIntervalMinutes(progressIntervalMinutes)) {
      setError('请输入 1–1440 之间的整数。');
      return;
    }
    busy.current = true;
    setPhase('saving');
    setError(null);
    setSaved(false);
    try {
      if (languageAvailable && language !== savedLanguage) {
        unwrapDeliverySyncResult(await languageRpcCall(
          DELIVERY_SYNC_SETTINGS_ENDPOINTS.setLanguage,
          { language },
        ));
        if (mounted.current) setSavedLanguage(language);
      }
      // Send the icons already trimmed: the Host normalizes them anyway, and
      // the echoed document then matches the field the reader is looking at.
      const settings = normalizeDeliverySyncSettings(unwrapDeliverySyncResult(await rpcCall(
        DELIVERY_SYNC_SETTINGS_ENDPOINTS.set,
        {
          ...values,
          progressIntervalMinutes,
          inputIcon: normalizeDeliverySyncIcon(values.inputIcon),
          modelIcon: normalizeDeliverySyncIcon(values.modelIcon),
        },
      )));
      if (!settings) throw new Error('会话同步设置返回了无法识别的响应。');
      if (!mounted.current) return;
      setValues(settings);
      setSaved(true);
    } catch (caught) {
      if (mounted.current) setError(caught.message || '无法读取或保存会话同步设置，请稍后重试。');
    } finally {
      busy.current = false;
      if (mounted.current) setPhase('ready');
    }
  };

  const disabled = phase !== 'ready';
  const iconHint = '最多 32 个字符；留空则不添加前缀。';
  const rows = [
    {
      key: 'mirrorUserInput',
      icon: 'inputIcon',
      title: '镜像 Web 中输入的消息',
      help: '在 Web GUI 中发送的消息会作为一条带前缀的消息转发到本聊天的会话同步目标。',
      iconLabel: '输入前缀图标',
    },
    {
      key: 'deliverModelAnswers',
      icon: 'modelIcon',
      title: '投递模型回答',
      help: '其他回合（Web 输入、定时提醒、子代理通知等）的模型回答会发送到会话同步目标。',
      iconLabel: '回答前缀图标',
    },
  ];

  const helpId = `${id}-help`;

  const head = h('div', { className: 'dim-globalHead' },
    h('div', { className: 'dim-globalHeadTitle' },
      h('h3', null, '会话同步'),
      h('div', { className: 'dim-globalTtlHelp' },
        h('button', {
          type: 'button',
          className: 'dim-channelHelpButton dim-globalTtlHelpButton',
          'aria-label': '查看会话同步说明',
          'aria-describedby': helpId,
        }, h('span', { 'aria-hidden': 'true' }, '?')),
        h('div', {
          id: helpId,
          className: 'dim-globalTtlTooltip dim-deliverySyncTooltip',
          role: 'tooltip',
        }, 'Web 输入、定时提醒等回合按所选内容投递到已开启会话同步的目标。IM 发起的任务只向原聊天汇报进展，无需开启会话同步。消息语言也用于机器人命令菜单。'))));

  const languageField = h('div', { className: 'dim-deliverySyncField' },
    h('div', { className: 'dim-deliverySyncLabel' },
      h('label', { htmlFor: `${id}-language` }, '插件消息语言'),
      h('p', { className: 'dim-deliverySyncHelp', id: `${id}-language-help` },
        languageAvailable
          ? '默认跟随 DSH 界面语言；可以单独固定机器人消息的语言。'
          : '语言设置暂不可用。')),
    h('select', {
      id: `${id}-language`,
      className: 'dim-globalTtlInput dim-deliverySyncSelect',
      value: language,
      disabled: disabled || !languageAvailable,
      'aria-describedby': `${id}-language-help`,
      onChange: (event) => { setLanguage(event.target.value); setSaved(false); setError(null); },
    }, ...MESSAGE_LANGUAGE_OPTIONS.map((option) => h('option', {
      key: option.value,
      value: option.value,
    }, option.label))));

  const iconFields = rows.map((row) => h('div', { className: 'dim-deliverySyncField', key: row.key },
    h('div', { className: 'dim-deliverySyncLabel' },
      h('label', { className: 'dim-deliverySyncCheckLabel', htmlFor: `${id}-${row.key}` },
        h('input', {
          id: `${id}-${row.key}`,
          type: 'checkbox',
          checked: values[row.key] === true,
          disabled,
          'aria-describedby': `${id}-${row.key}-help`,
          onChange: (event) => edit({ [row.key]: event.target.checked }),
        }),
        h('span', null, row.title)),
      h('p', { className: 'dim-deliverySyncHelp', id: `${id}-${row.key}-help` }, row.help)),
    h('div', { className: 'dim-deliverySyncIcon' },
      h('input', {
        id: `${id}-${row.icon}`,
        className: 'dim-globalTtlInput dim-deliverySyncIconInput',
        type: 'text',
        value: values[row.icon],
        maxLength: 32,
        autoComplete: 'off',
        placeholder: '🔔',
        'aria-label': row.iconLabel,
        'aria-describedby': `${id}-${row.icon}-help`,
        disabled,
        onChange: (event) => edit({ [row.icon]: event.target.value }),
      }),
      h('p', { className: 'dim-deliverySyncHelp', id: `${id}-${row.icon}-help` }, iconHint))));

  const progressField = h('div', { className: 'dim-deliverySyncField' },
    h('div', { className: 'dim-deliverySyncLabel' },
      h('label', { className: 'dim-deliverySyncCheckLabel', htmlFor: `${id}-progress` },
        h('input', {
          id: `${id}-progress`, type: 'checkbox', checked: values.deliverIntermediateProgress, disabled,
          'aria-describedby': `${id}-progress-help`,
          onChange: (event) => edit({
            deliverIntermediateProgress: event.target.checked,
            progressIntervalMinutes: validProgressIntervalMinutes(Number(values.progressIntervalMinutes))
              ? values.progressIntervalMinutes : DEFAULT_DELIVERY_SYNC_SETTINGS.progressIntervalMinutes,
          }),
        }),
        h('span', null, '中间结果汇报')),
      h('p', { className: 'dim-deliverySyncHelp', id: `${id}-progress-help` },
        '定时合并发送模型在任务过程中写给你看的进展，不包含思维链或工具日志。')),
    h('div', { className: 'dim-deliverySyncIcon' },
      h('label', { htmlFor: `${id}-interval` }, '汇报频率（每隔几分钟）'),
      h('input', {
        id: `${id}-interval`, type: 'number', min: 1, max: 1440, step: 1, required: true,
        className: 'dim-globalTtlInput dim-deliverySyncIconInput',
        value: values.progressIntervalMinutes, disabled: disabled || !values.deliverIntermediateProgress,
        'aria-describedby': `${id}-interval-help`,
        onChange: (event) => edit({ progressIntervalMinutes: event.target.value }),
      }),
      h('p', { className: 'dim-deliverySyncHelp', id: `${id}-interval-help` }, '请输入 1–1440 之间的整数。')));

  const actions = h('div', { className: 'dim-imageSettingsActions' },
    h('button', {
      type: 'submit',
      className: 'dim-deliveryButton dim-globalSaveButton',
      'data-kind': 'primary',
      disabled,
    }, phase === 'saving' ? '保存中…' : '保存投递设置'),
    phase === 'error'
      ? h('button', {
        type: 'button',
        className: 'dim-deliveryButton dim-globalSaveButton',
        onClick: () => void load(),
      }, '重试')
      : null);

  return h('section', {
    className: 'dim-globalSection dim-deliverySyncSettings',
    'aria-label': '会话同步',
    'aria-busy': phase === 'loading' || phase === 'saving',
  },
  head,
  h('p', { className: 'dim-deliverySyncHelp' }, '以下投递开关对所有机器人生效。勾选需要同步的内容后，请保存投递设置。'),
  h('form', { onSubmit: save },
    h('div', { className: 'dim-deliverySyncFields' }, languageField, ...iconFields, progressField),
    actions),
  error
    ? h('p', {
      className: 'dim-globalInline dim-deliverySyncFeedback',
      'data-tone': 'error',
      role: 'alert',
    }, error)
    : null,
  saved ? h('p', { className: 'dim-globalInline dim-deliverySyncFeedback', role: 'status' }, '已保存') : null,
  phase === 'loading'
    ? h('p', { className: 'dim-globalInline dim-deliverySyncFeedback', role: 'status' }, '正在读取投递设置…')
    : null);
}
