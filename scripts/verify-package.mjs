import { access, readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');

async function readSourceTree(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const chunks = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      chunks.push(await readSourceTree(path));
    } else if (entry.isFile() && /\.m?js$/u.test(entry.name)) {
      chunks.push(await readFile(path, 'utf8'));
    }
  }
  return chunks.join('\n');
}

const required = [
  'lib/index.js',
  'lib/client.js',
  'bin/dsh-im.mjs',
  'cordis.patch.yml',
  'scripts/verify-injected-context.mjs',
  'README.md',
  'README.en.md',
  'PROACTIVE_DELIVERY.md',
  'PROACTIVE_DELIVERY.en.md',
  'THIRD_PARTY_NOTICES.md',
  'plugin-src/client/channels/dingtalk/index.js',
  'plugin-src/client/channels/slack/index.js',
  'plugin-src/client/i18n.js',
  'plugin-src/client/update-panel.js',
  'plugin-src/client/context-enhancement.js',
  'plugin-src/host/update-service.mjs',
  'plugin-src/host/update-runtime.mjs',
  'plugin-src/host/update-rpc.mjs',
  'plugin-src/host/channels/feishu/index.mjs',
  'plugin-src/host/channels/weixin/index.mjs',
  'plugin-src/host/channels/dingtalk/index.mjs',
  'plugin-src/host/channels/qq/index.mjs',
  'plugin-src/host/channels/slack/index.mjs',
  'plugin-src/host/channels/wecom/index.mjs',
  'plugin-src/host/channels/telegram/index.mjs',
  'plugin-src/host/channels/discord/index.mjs',
  'plugin-src/host/channels/whatsapp/index.mjs',
  'plugin-src/host/channels/matrix/index.mjs',
  'plugin-src/client/channels/matrix/index.js',
  'src/channels/feishu/feishu-runtime.mjs',
  'src/channels/weixin/weixin-runtime.mjs',
  'src/channels/dingtalk/dingtalk-runtime.mjs',
  'src/channels/qq/qq-runtime.mjs',
  'src/channels/qq/voice-worker.mjs',
  'src/channels/slack/slack-runtime.mjs',
  'src/channels/wecom/wecom-runtime.mjs',
  'src/channels/telegram/telegram-runtime.mjs',
  'src/channels/telegram/telegram-http.mjs',
  'src/channels/discord/discord-runtime.mjs',
  'src/channels/whatsapp/whatsapp-runtime.mjs',
  'src/channels/whatsapp/whatsapp-web-session.mjs',
  'src/channels/matrix/matrix-runtime.mjs',
  'src/channels/matrix/matrix-api.mjs',
  'src/channels/shared/context-enhancement.mjs',
];
await Promise.all(required.map((path) => access(resolve(root, path))));

const [
  client,
  host,
  patch,
  manifestText,
  lockText,
  hostSource,
  clientEntrySource,
  clientSources,
  executable,
] = await Promise.all([
  readFile(resolve(root, 'lib/client.js'), 'utf8'),
  readFile(resolve(root, 'lib/index.js'), 'utf8'),
  readFile(resolve(root, 'cordis.patch.yml'), 'utf8'),
  readFile(resolve(root, 'package.json'), 'utf8'),
  readFile(resolve(root, 'package-lock.json'), 'utf8'),
  readFile(resolve(root, 'plugin-src/host/index.mjs'), 'utf8'),
  readFile(resolve(root, 'plugin-src/client/index.js'), 'utf8'),
  readSourceTree(resolve(root, 'plugin-src/client')),
  stat(resolve(root, 'bin/dsh-im.mjs')),
]);
const manifest = JSON.parse(manifestText);
const lock = JSON.parse(lockText);

// DSH runtime packages use module-local Symbol keys, so a second physical copy breaks Host lookup.
const forbiddenDshDependency = /^@deepseek-ai\/dsh-/;
const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
for (const section of dependencySections) {
  for (const name of Object.keys(manifest[section] ?? {})) {
    if (forbiddenDshDependency.test(name)) {
      throw new Error(
        `${name} must not be declared in ${section}; DSH runtime packages must come from the host`,
      );
    }
  }
}
const bundledDependencies = manifest.bundleDependencies ?? manifest.bundledDependencies ?? [];
if (Array.isArray(bundledDependencies)) {
  for (const name of bundledDependencies) {
    if (forbiddenDshDependency.test(name)) {
      throw new Error(`${name} must not be bundled; DSH runtime packages must come from the host`);
    }
  }
}
const forbiddenDshLockPaths = Object.keys(lock.packages ?? {}).filter((path) => (
  /(?:^|\/)node_modules\/@deepseek-ai\/dsh-[^/]+(?:\/|$)/.test(path)
));
if (forbiddenDshLockPaths.length > 0) {
  throw new Error(
    `package lock must not install DSH runtime packages: ${forbiddenDshLockPaths.join(', ')}`,
  );
}

// The client inject list and the compatibility baseline both name host-side
// packages and releases that live outside this repository, so a stale entry
// passes every bundle assertion below while it silently costs the client row its
// load order (or advertises a baseline the build was never verified against).
const compatibility = manifest.dsh?.compatibility ?? {};
const clientInject = manifest.dsh?.client?.inject ?? [];
if (typeof compatibility.dsh !== 'string'
  || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(compatibility.dsh)
  || compatibility.dshReleases?.[compatibility.dsh] !== 'compatible') {
  throw new Error('dsh.compatibility.dsh must name a release that dshReleases marks compatible');
}
if (clientInject.length === 0 || new Set(clientInject).size !== clientInject.length) {
  throw new Error('dsh.client.inject must list unique DSH client packages');
}
for (const name of clientInject) {
  if (!/^@deepseek-ai\/dsh-client-[a-z0-9-]+$/u.test(name)) {
    throw new Error(`dsh.client.inject must name DSH client packages: ${name}`);
  }
}
// Neither package is a Web client row on DSH 0.2.2-rc.5: the runtime package
// stopped publishing after 0.1.1-rc.2 and ui-slots is the registry core without
// a client entry. Injecting them waits for rows that never arrive.
for (const retired of ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-slots']) {
  if (clientInject.includes(retired)) {
    throw new Error(`${retired} is not a loadable DSH 0.2.2-rc.5 client row`);
  }
}

if (!/\bid\s*:\s*["']@xmanrui\/dsh-im["']/u.test(client)) {
  throw new Error('client bundle does not register the dsh-im loader id');
}
const sourceSectionMarkers = [
  /ctx\.slots\.inject\(\s*["']settings\.section["']/u,
  /name\s*:\s*["']settings\.section["']/u,
  /id\s*:\s*["']xmanrui-dsh-im["']/u,
  /order\s*:\s*21\b/u,
  /label\s*:\s*\(\)\s*=>\s*t\(\s*["']IM机器人["']\s*\)/u,
  /locale\s*:\s*IM_LOCALE_NAMESPACE\b/u,
];
const bundleSectionPattern = /name\s*:\s*["']settings\.section["']\s*,\s*id\s*:\s*["']xmanrui-dsh-im["']\s*,\s*order\s*:\s*21\s*,\s*label\s*:\s*\(\)\s*=>\s*[$A-Z_a-z][$\w]*\(\s*["']IM(?:机器人|\\u673A\\u5668\\u4EBA)["']\s*\)\s*,\s*locale\s*:\s*(?:[$A-Z_a-z][$\w]*|["']dsh-im["'])/u;
if (sourceSectionMarkers.some((pattern) => !pattern.test(clientEntrySource))
  || !/IM_LOCALE_NAMESPACE\s*=\s*["']dsh-im["']/u.test(clientSources)
  || !bundleSectionPattern.test(client)) {
  throw new Error('client bundle does not register the localized top-level IM settings section');
}
if ((client.match(/\.slots\.inject\(\s*["']settings\.section["']/gu) ?? []).length !== 1) {
  throw new Error('client bundle must register exactly one top-level settings section');
}
if (client.includes('settings.plugins.tab') || clientSources.includes('settings.plugins.tab')) {
  throw new Error('client source or bundle still contains the legacy Plugins-tab settings entry');
}
// Connections still have no channel-enable toggle. Checkable inputs are owned
// only by the shared context editor, the saved-target Session sync row, the
// email settings, Telegram thinking traces and group triggers, Feishu panel settings,
// the conversation-directory settings form, the delivery-target picker, and
// the general Delivery tab.
// The context editor contains one switch template and one mapped field-input
// template; the delivery target adds one ordinary checkbox template; the
// delivery-target picker adds one checkbox template mapped over suggestions.
// Telegram has three trace checkboxes (traces, numbering and Check) and
// one group service message checkbox.
// General settings adds three switch templates for
// shared reply content, Feishu panel preferences and QQ voice messages.
// Conversation-directory settings adds one
// switch template reused for the bot override and channel default. The Delivery
// tab adds one ordinary checkbox template mapped over its two switches (mirror
// Web input, deliver model answers).
const contextEditorSource = await readFile(resolve(root, 'plugin-src/client/context-enhancement.js'), 'utf8');
const deliverySettingsSource = await readFile(resolve(root, 'plugin-src/client/delivery-settings.js'), 'utf8');
const emailSettingsSource = await readFile(resolve(root, 'plugin-src/client/channels/email/index.js'), 'utf8');
const thinkingTracesSource = await readFile(resolve(root, 'plugin-src/client/channels/telegram/thinking-traces.js'), 'utf8');
const telegramGroupTriggersSource = await readFile(
  resolve(root, 'plugin-src/client/channels/telegram/group-triggers-settings.js'),
  'utf8',
);
const botGeneralSettingsSource = await readFile(resolve(root, 'plugin-src/client/bot-general-settings.js'), 'utf8');
const conversationDirectorySettingsSource = await readFile(resolve(root, 'plugin-src/client/channels/feishu/conversation-directory-settings.js'), 'utf8');
const deliverySyncSettingsSource = await readFile(
  resolve(root, 'plugin-src/client/delivery-sync-settings.js'),
  'utf8',
);
// The per-channel proxy section owns three ordinary checkboxes: two in the
// channel proxy form and one in the channel-row toggle. Nothing in it is a
// switch template.
const proxySettingsSource = await readFile(resolve(root, 'plugin-src/client/proxy-settings.js'), 'utf8');
const channelProxyToggleSource = await readFile(resolve(root, 'plugin-src/client/channel-proxy-toggle.js'), 'utf8');
const otherClientSources = clientSources
  .replace(contextEditorSource, '')
  .replace(deliverySettingsSource, '')
  .replace(emailSettingsSource, '')
  .replace(thinkingTracesSource, '')
  .replace(telegramGroupTriggersSource, '')
  .replace(botGeneralSettingsSource, '')
  .replace(conversationDirectorySettingsSource, '')
  .replace(deliverySyncSettingsSource, '')
  .replace(proxySettingsSource, '')
  .replace(channelProxyToggleSource, '');
if (/role:\s*["']switch|type:\s*["']checkbox/.test(otherClientSources)
  || (deliverySettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2
  || /role:\s*["']switch["']/u.test(deliverySettingsSource)
  || (thinkingTracesSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 3
  || /role:\s*["']switch["']/u.test(thinkingTracesSource)
  || (telegramGroupTriggersSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || /role:\s*["']switch["']/u.test(telegramGroupTriggersSource)
  || (botGeneralSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 3
  || (botGeneralSettingsSource.match(/role:\s*["']switch["']/g) ?? []).length !== 3
  || (conversationDirectorySettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || (conversationDirectorySettingsSource.match(/role:\s*["']switch["']/g) ?? []).length !== 1
  || (deliverySyncSettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || /role:\s*["']switch["']/u.test(deliverySyncSettingsSource)
  || (proxySettingsSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 2
  || /role:\s*["']switch["']/u.test(proxySettingsSource)
  || (channelProxyToggleSource.match(/type:\s*["']checkbox["']/g) ?? []).length !== 1
  || /role:\s*["']switch["']/u.test(channelProxyToggleSource)
  || (client.match(/role:\s*["']switch["']/g) ?? []).length !== 5
  || (client.match(/type:\s*["']checkbox["']/g) ?? []).length !== 16) {
  throw new Error('checkable inputs must be limited to context enhancement, Session sync, email settings, Telegram thinking traces and group triggers, Feishu panel settings, QQ voice, reply content, conversation-directory settings, the delivery-target picker, the Delivery tab, and the per-channel proxy section');
}
if (!host.includes('bot.voice.set') || !client.includes('bot.voice.set')
  || !host.includes('src/channels/qq/voice-worker.mjs')) {
  throw new Error('QQ voice settings or encoder worker missing from the plugin bundle');
}
for (const marker of ['bot.conversation-directory.set', 'bot.conversation-directory.default.set']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`conversation-directory RPC endpoint missing from Host or Client bundle: ${marker}`);
  }
}
for (const marker of ['bot.context-enhancement.set', '<dsh_im_source>', '<dsh_im_source_guidance>']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`context-enhancement marker missing from Host or Client bundle: ${marker}`);
  }
}
if (!client.includes('container-type: inline-size')
  || !client.includes('@container (max-width: 680px)')) {
  throw new Error('client bundle does not contain the narrow-panel DingTalk QR layout');
}
for (const marker of ['/feishu', '/weixin', '/dingtalk', '/wecom', '/qq', '/slack', '/telegram', '/discord', '/whatsapp', '/matrix']) {
  if (!host.includes(marker)) {
    throw new Error(`host bundle does not contain the internal ${marker} RPC provider`);
  }
}
for (const marker of ['update.status', 'update.check', 'update.install']) {
  if (!host.includes(marker) || !client.includes(marker)) {
    throw new Error(`update RPC endpoint missing from Host or Client bundle: ${marker}`);
  }
}
if (!host.includes('https://registry.npmjs.org/') || !host.includes('desktopPnpm')) {
  throw new Error('host bundle is missing the npm updater or Desktop package-management adapter');
}
for (const marker of ['/session Session ID', 'bindWorkspaceSession', 'session-subagent-unsupported']) {
  if (!host.includes(marker)) {
    throw new Error(`host bundle does not contain the Session binding marker: ${marker}`);
  }
}
if (/@xmanrui\/dsh-(?:feishu|weixin|dingtalk)/.test(host)) {
  throw new Error('host bundle still imports an external channel plugin');
}
if (/@xmanrui\/dsh-(?:feishu|weixin|dingtalk)/.test(
  manifestText + lockText + hostSource + clientSources,
)) {
  throw new Error('source or package metadata still depends on an external channel plugin');
}
if (!patch.includes("name: '@xmanrui/dsh-im'") || /dsh-(?:feishu|weixin|dingtalk)/.test(patch)) {
  throw new Error('bundle patch must activate only dsh-im');
}
for (const name of ['@xmanrui/dsh-feishu', '@xmanrui/dsh-weixin', '@xmanrui/dsh-dingtalk']) {
  if (manifest.dependencies?.[name]) {
    throw new Error(`${name} must not remain an external dependency`);
  }
}
const directDependencies = {
  'dingtalk-stream': '2.1.4',
  '@tencent-connect/qqbot-connector': '1.2.0',
  '@tencent-connect/qqbot-nodejs': '1.1.0',
  '@wecom/aibot-node-sdk': '1.0.7',
  qrcode: '1.5.4',
  undici: '7.30.1',
};
for (const [name, version] of Object.entries(directDependencies)) {
  if (manifest.dependencies?.[name] !== version) {
    throw new Error(`${name} must be a pinned direct dependency at ${version}`);
  }
}
const bundledBuildDependencies = {
  '@larksuiteoapi/node-sdk': '1.73.0',
  '@whiskeysockets/baileys': '7.0.0-rc14',
  'https-proxy-agent': '5.0.1',
};
for (const [name, version] of Object.entries(bundledBuildDependencies)) {
  if (manifest.dependencies?.[name] !== undefined) {
    throw new Error(`${name} must not remain a runtime dependency`);
  }
  if (manifest.devDependencies?.[name] !== version) {
    throw new Error(`${name} must be a pinned build dependency at ${version}`);
  }
}
if (lock.packages?.['node_modules/protobufjs']?.dev !== true) {
  throw new Error('protobufjs must remain build-only in the package lock');
}
if (manifest.bin?.['dsh-im'] !== 'bin/dsh-im.mjs') {
  throw new Error('package manifest must publish the dsh-im executable');
}
if (/(?:from\s*|import\s*\(|require\s*\()\s*["'](?:@larksuiteoapi\/node-sdk|@whiskeysockets\/baileys|https-proxy-agent|protobufjs)(?:\/[^"']*)?["']/.test(host)) {
  throw new Error('host bundle must not import a bundled SDK, proxy agent, or protobufjs at runtime');
}
if (!/(?:from\s*|import\s*\()\s*["']undici["']/.test(host)) {
  throw new Error('host bundle must retain undici as an external runtime dependency');
}
if (process.platform !== 'win32' && (executable.mode & 0o111) === 0) {
  throw new Error('dsh-im CLI is not executable');
}
if (/private-bot-token|must-be-rolled-back|DEEPSEEK_API_KEY=/.test(client + host)) {
  throw new Error('built artifacts contain a test or environment secret marker');
}
const { createImHostPlugin } = await import(pathToFileURL(resolve(root, 'lib/index.js')).href);
let deliveryApi;
await createImHostPlugin().apply({
  provide(name, service) {
    if (name === 'dshIm') deliveryApi = service;
  },
  // Inspect the published service without starting channels or opening connections.
  inject() {},
});
if (typeof deliveryApi?.createTarget !== 'function') {
  throw new Error('host bundle must expose dshIm.createTarget; rebuild before publishing');
}

console.log('Verified dsh-im package artifacts.');
