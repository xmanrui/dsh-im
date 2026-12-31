import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOpenDALRuntime, loadRuntime } from '../plugin-src/host/opendal-runtime.mjs';

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'opendal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(dir, version = '0.50.0', broken = false) {
  const root = join(dir, 'node_modules', 'opendal');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'opendal', version }));
  await writeFile(join(root, 'index.js'), `exports.Operator = class {
    constructor(service) {
      if (service !== 'memory') throw Error('wrong backend');
      if (${broken}) throw Error('binding failed');
    }
  };`);
}

test('missing local package never resolves an installed parent', async (t) => {
  const dir = await temporary(t);
  await fixture(dir);
  await mkdir(join(dir, 'child'));
  await assert.rejects(loadRuntime(join(dir, 'child')), { code: 'MODULE_NOT_FOUND' });
});

test('rejects other versions before loading the binding', async (t) => {
  const dir = await temporary(t);
  await fixture(dir, '0.50.1', true);
  await assert.rejects(loadRuntime(dir), /OPENDAL_VERSION/);
});

test('detection is read-only and concurrent installs share one promise', async (t) => {
  const root = await temporary(t);
  let calls = 0;
  const host = createOpenDALRuntime({ root, env: {}, runNpm: async (args, cwd) => {
    calls++;
    assert.deepEqual(args, ['install', 'opendal@0.50.0', '--ignore-scripts', '--include=optional']);
    await fixture(cwd);
  } });
  assert.deepEqual(await readdir(root), []);
  assert.equal((await host.detect()).ready, false);
  assert.deepEqual(await readdir(root), []);
  const first = host.install();
  assert.equal(host.install(), first);
  assert.equal(createOpenDALRuntime({ root, env: {} }).install(), first);
  const Operator = await first;
  assert.equal(calls, 1);
  assert.equal(await createOpenDALRuntime({ root, env: {} }).load(), Operator);
  assert.equal((await host.detect()).ready, true);
});

test('npm or native failure preserves current, cleans staging and permits retry', async (t) => {
  const root = await temporary(t);
  let attempt = 0;
  const host = createOpenDALRuntime({ root, env: {}, runNpm: async (_, cwd) => {
    attempt++;
    if (attempt === 2) throw Error('npm failed');
    await fixture(cwd, '0.50.0', attempt === 3);
  } });
  const old = await host.install();
  const before = await readdir(root, { recursive: true });
  for (const error of [/npm failed/, /binding failed/]) {
    await assert.rejects(host.install(), error);
    assert.deepEqual(await readdir(root, { recursive: true }), before);
    assert.equal(await host.load(), old);
  }
  const replacement = await host.install();
  assert.notEqual(replacement, old);
  assert.equal(await host.load(), replacement);
});

test('preinstall only probes the configured path, even when missing', async (t) => {
  const root = await temporary(t);
  const dir = join(root, 'preinstalled');
  const host = createOpenDALRuntime({ root, env: { DSH_IM_OPENDAL_DIR: dir }, runNpm: assert.fail });
  await assert.rejects(host.install(), { code: 'MODULE_NOT_FOUND' });
  assert.deepEqual(await readdir(root), []);
  await fixture(dir);
  const before = await readdir(root, { recursive: true });
  assert.deepEqual(await host.detect(), { ready: true, preinstalled: true });
  assert.equal(await host.install(), await loadRuntime(dir));
  assert.deepEqual(await readdir(root, { recursive: true }), before);
});

test('npm selection uses Node and an absolute CLI or fails closed', async (t) => {
  const { resolveNpm } = await import('../plugin-src/host/opendal-runtime.mjs');
  const { realpath } = await import('node:fs/promises');
  const root = await realpath(await temporary(t));
  const cli = join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  await mkdir(join(cli, '..'), { recursive: true });
  await writeFile(cli, '');
  const node = join(root, 'node.exe');
  await writeFile(node, '', { mode: 0o755 });
  const windows = { platform: 'win32', execPath: node, env: {} };
  assert.deepEqual(await resolveNpm(windows), [node, cli]);
  const env = { npm_execpath: cli };
  assert.deepEqual(await resolveNpm({ env }), [process.execPath, cli]);
  const unavailable = { code: 'OPENDAL_NPM_UNAVAILABLE' };
  await assert.rejects(resolveNpm({ env, electron: true }), unavailable);
  await rm(cli);
  await assert.rejects(resolveNpm(windows), unavailable);
});

test('repairs retain current and previous without sweeping unrelated staging', async (t) => {
  const root = await temporary(t);
  const other = join(root, 'v0.50.0-abcdef');
  await mkdir(other);
  const dirs = [];
  const host = createOpenDALRuntime({ root, env: {}, runNpm: async (_, dir) => {
    dirs.push(dir);
    await fixture(dir);
  } });
  const first = await host.install();
  const instance = new first('memory');
  await host.install();
  const previous = await host.install();
  const current = await host.install();
  assert.deepEqual((await readdir(root)).map(name => join(root, name)).sort(),
    [other, join(root, 'current'), ...dirs.slice(-2)].sort());
  assert.equal(await host.load(), current);
  assert.equal(await loadRuntime(dirs[2]), previous);
  assert.ok(instance instanceof first);
});
