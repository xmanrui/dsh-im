#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const PACKAGE_NAME = '@xmanrui/dsh-im';
const DEFAULT_SOURCE = 'github:xmanrui/dsh-im';
const LEGACY_PACKAGES = [
  '@xmanrui/dsh-feishu',
  '@xmanrui/dsh-weixin',
  '@xmanrui/dsh-dingtalk',
];

function usage() {
  console.log(`Usage:
  dsh-im install [--profile web] [--source <package-spec>]
  dsh-im uninstall [--profile web]

Examples:
  npx -y github:xmanrui/dsh-im install
  dsh-im install --source .`);
}

function takeOption(args, name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

function runDsh(args) {
  const result = spawnSync('dsh', args, {
    cwd: tmpdir(),
    stdio: 'inherit',
    shell: false,
  });
  if (result.error?.code === 'ENOENT') {
    throw new Error('找不到 dsh，请先安装 DeepSeek Harness 并确保 dsh 在 PATH 中。');
  }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`dsh 退出，状态码 ${result.status ?? 1}`);
}

async function directProfilePackages(profile) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profilePackage = join(dshHome, 'profiles', profile, 'package.json');
  try {
    const manifest = JSON.parse(await readFile(profilePackage, 'utf8'));
    const bundles = new Set(manifest.dsh?.profile?.bundles ?? []);
    const dependencies = manifest.dependencies ?? {};
    return new Set(LEGACY_PACKAGES.filter((name) => dependencies[name] || bundles.has(name)));
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set();
    throw new Error(`无法读取 Harness 配置 ${profilePackage}：${error.message}`);
  }
}

/** Major version of the pnpm `dsh plugin` will reach through PATH; null when it cannot be determined. */
function currentPnpmMajor() {
  // npm/corepack expose .cmd shims on Windows that only a shell can start; the argv is constant, so
  // enabling the shell there has no injection surface. The probe runs from tmpdir() to mirror runDsh,
  // so corepack resolves the same version it would for the actual command.
  const result = spawnSync('pnpm', ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    cwd: tmpdir(),
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const match = result.stdout.trim().match(/^(\d+)\./);
  return match ? Number(match[1]) : null;
}

/** The pnpm major that built node_modules, from the manifest pnpm writes: YAML through 11, JSON since 12. */
function builtPnpmMajor(modules) {
  const match = modules.match(/^\s*["']?packageManager["']?\s*:\s*["']?pnpm@(\d+)\./m);
  return match ? Number(match[1]) : null;
}

/**
 * Refuse to run when the profile's node_modules was built by another pnpm major. How pnpm treats a
 * cross-major node_modules varies by version (12.17 and newer refuse outright; older versions may
 * rebuild, but every major appends its own directory under any storeDir, so a storeDir override
 * cannot fix an install and the automatic rollback fails the same way once an install goes wrong).
 * The refusal is fail-closed on purpose: remedy 1 costs a re-download of store-cached packages,
 * while the destructive path costs a broken profile. Skips silently whenever the check cannot
 * decide (no node_modules yet, unrecognisable manifest, no pnpm on PATH — the dsh command reports
 * that itself), and never assumes more than the default PATH resolution: a profile or host that
 * pins pnpmCommand runs its own pnpm regardless.
 */
async function assertCompatiblePnpmModules(profile, remedy, operation) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const modulesDir = join(dshHome, 'profiles', profile, 'node_modules');
  let modules;
  try {
    modules = await readFile(join(modulesDir, '.modules.yaml'), 'utf8');
  } catch {
    return;
  }
  const builtMajor = builtPnpmMajor(modules);
  const runningMajor = currentPnpmMajor();
  if (builtMajor === null || runningMajor === null || builtMajor === runningMajor) return;
  const windows = process.platform === 'win32';
  const wipe = windows
    ? `Remove-Item -Recurse -Force "${modulesDir}"`
    : `rm -rf "${modulesDir}"`;
  const repath = windows
    ? `$env:PATH = "<pnpm ${builtMajor} 所在目录>;$env:PATH";`
    : `PATH="/opt/homebrew/bin:$PATH"`;
  throw new Error([
    `profile ${profile} 的 node_modules 由 pnpm ${builtMajor}.x 建成，而 \`dsh plugin\` 会通过 PATH 调到 pnpm ${runningMajor}.x，本次${operation}很可能失败：pnpm 跨大版本复用 node_modules 的行为随版本而异（12.17 起会以 ERR_PNPM_MODULES_BREAKING_CHANGE 拒绝执行），且各版本会在任何 storeDir 下再拼自己的版本目录，调整 storeDir 修不好；一旦执行失败，失败后的自动回滚也会以同样方式失败。`,
    '任选其一处理后重跑本命令：',
    `  1) 清空 node_modules 让当前 pnpm 重建（插件市场的 UI 安装只能走这条；已装插件会按 package.json 自动恢复，包会重新下载一次）：`,
    `     ${wipe}`,
    `  2) 改用 pnpm ${builtMajor}.x 执行同一命令（把该版本的 pnpm 提到 PATH 最前，路径按本机安装位置调整；macOS Homebrew 安装在 /opt/homebrew/bin）：`,
    `     ${repath} ${remedy}`,
    '（若 profile 或宿主通过 pnpmCommand 固定了 pnpm 路径，本探测可能不代表实际执行的那份 pnpm。）',
  ].join('\n'));
}

const args = process.argv.slice(2);
const command = args.shift();

if (!command || command === '--help' || command === '-h') {
  usage();
  process.exit(0);
}

try {
  const profile = takeOption(args, '--profile', 'web');
  if (command === 'install') {
    const requested = takeOption(args, '--source', DEFAULT_SOURCE);
    const source = requested === '.' || requested === '..'
      || requested.startsWith('./') || requested.startsWith('../')
      ? resolve(process.cwd(), requested)
      : (isAbsolute(requested) ? requested : requested);
    if (args.length > 0) throw new Error(`无法识别的参数：${args.join(' ')}`);

    await assertCompatiblePnpmModules(profile, `dsh plugin --profile ${profile} add --save-exact ${source}`, '安装');

    const legacy = await directProfilePackages(profile);
    runDsh(['plugin', '--profile', profile, 'add', '--save-exact', source]);
    for (const packageName of legacy) {
      runDsh(['plugin', '--profile', profile, 'remove', packageName]);
    }
    console.log('\nIM 机器人插件已安装。请重启 dsh web、刷新浏览器，然后打开「设置 → IM机器人」。');
    if (legacy.size > 0) {
      console.log('已用 dsh-im 替换独立飞书/微信/钉钉插件；原有凭据和扫码绑定保持不变。');
    }
  } else if (command === 'uninstall') {
    if (args.length > 0) throw new Error(`无法识别的参数：${args.join(' ')}`);
    await assertCompatiblePnpmModules(profile, `dsh plugin --profile ${profile} remove ${PACKAGE_NAME}`, '卸载');
    runDsh(['plugin', '--profile', profile, 'remove', PACKAGE_NAME]);
    console.log('\nIM 机器人插件已卸载。请重启 dsh web。');
  } else {
    throw new Error(`无法识别的命令：${command}`);
  }
} catch (error) {
  console.error(`dsh-im: ${error.message}`);
  process.exit(1);
}
