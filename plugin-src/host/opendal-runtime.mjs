import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const VERSION = '0.50.0';
const pending = new Map();
const execute = promisify(execFile);

function missing(error) {
  if (error.code === 'ENOENT') error.code = 'MODULE_NOT_FOUND';
  throw error;
}

export async function loadRuntime(dir) {
  const root = resolve(dir, 'node_modules', 'opendal');
  const manifest = join(root, 'package.json');
  const { version } = JSON.parse(await readFile(manifest, 'utf8').catch(missing));
  if (version !== VERSION) throw Object.assign(Error('OPENDAL_VERSION'), { code: 'OPENDAL_VERSION' });
  const { Operator } = createRequire(manifest)(root);
  new Operator('memory');
  return Operator;
}

export async function resolveNpm({ env = process.env, platform = process.platform,
  execPath = process.execPath, electron = process.versions.electron } = {}) {
  const code = 'OPENDAL_NPM_UNAVAILABLE';
  if (electron || !isAbsolute(execPath) || !await access(execPath, constants.X_OK).then(() => true, () => false)) {
    throw Object.assign(Error(code), { code });
  }
  const bin = dirname(execPath);
  const candidates = [env.npm_execpath];
  if (platform === 'win32') {
    candidates.push(join(bin, 'node_modules/npm/bin/npm-cli.js'));
  } else {
    candidates.push(join(bin, 'npm'), resolve(bin, '../lib/node_modules/npm/bin/npm-cli.js'));
    for (const dir of (env.PATH || '').split(delimiter)) {
      if (isAbsolute(dir)) candidates.push(join(dir, 'npm'));
    }
  }
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue;
    const cli = await realpath(candidate).catch(() => null);
    if (cli && basename(cli) === 'npm-cli.js' && (await stat(cli).catch(() => null))?.isFile()) {
      return [execPath, cli];
    }
  }
  throw Object.assign(Error(code), { code });
}

async function npm(args, cwd, env) {
  const [node, cli] = await resolveNpm({ env });
  return execute(node, [cli, ...args], { cwd, timeout: 15 * 60_000, windowsHide: true });
}

export function createOpenDALRuntime({ root, env = process.env, runNpm = (args, cwd) => npm(args, cwd, env) }) {
  const preset = env.DSH_IM_OPENDAL_DIR?.trim();
  const preinstalled = Boolean(preset);
  const directory = resolve(preset || root);
  const current = join(directory, 'current');

  async function load() {
    if (preinstalled) return loadRuntime(directory);
    const name = await readFile(current, 'utf8').catch(missing);
    if (!/^v[\d.]+-[a-zA-Z0-9]+$/.test(name)) throw Error('OPENDAL_POINTER');
    return loadRuntime(join(directory, name));
  }

  async function detect() {
    try {
      await load();
      return { ready: true, preinstalled };
    } catch (error) {
      return { ready: false, preinstalled, code: error.code || 'OPENDAL_INVALID' };
    }
  }

  async function stage() {
    await mkdir(directory, { recursive: true });
    const dir = await mkdtemp(join(directory, `v${VERSION}-`));
    try {
      // Give npm its own project boundary even inside another Node installation.
      await writeFile(join(dir, 'package.json'), '{"private":true}');
      await runNpm(['install', `opendal@${VERSION}`, '--ignore-scripts', '--include=optional'], dir);
      const Operator = await loadRuntime(dir);
      const pointer = join(dir, '.current');
      await writeFile(pointer, basename(dir));
      const previous = await readFile(current, 'utf8').catch(() => '');
      if (/^v[\d.]+-[a-zA-Z0-9]{6}$/.test(previous)) {
        await writeFile(join(dir, '.previous'), previous);
      }
      await rename(pointer, current);
      // Follow only published predecessors, never sweep potentially live staging dirs.
      await prune(previous).catch(() => {});
      return Operator;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(cleanup => {
        if (error instanceof Error && Object.isExtensible(error)) error.cleanupError = cleanup;
      });
      throw error;
    }
  }

  async function prune(previous) {
    if (!/^v[\d.]+-[a-zA-Z0-9]{6}$/.test(previous)) return;
    const obsolete = await readFile(join(directory, previous, '.previous'), 'utf8');
    if (!/^v[\d.]+-[a-zA-Z0-9]{6}$/.test(obsolete) || obsolete === previous) return;
    const target = join(directory, obsolete);
    const prefix = await realpath(target);
    if (dirname(prefix) !== await realpath(directory) || basename(prefix) !== obsolete) return;
    if (await readFile(current, 'utf8') === obsolete) return;
    await rm(target, { recursive: true, force: true });
    const { cache } = createRequire(current);
    for (const key of Object.keys(cache)) {
      if (key.startsWith(join(prefix, 'node_modules') + (process.platform === 'win32' ? '\\' : '/'))) delete cache[key];
    }
  }

  function install() {
    if (preinstalled) return load();
    if (!pending.has(directory)) {
      pending.set(directory, stage().finally(() => pending.delete(directory)));
    }
    return pending.get(directory);
  }

  return { detect, load, install };
}
