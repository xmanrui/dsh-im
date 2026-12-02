import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const installer = join(root, 'bin', 'dsh-im.mjs');

/** A profile home with an optional .modules.yaml and a fake pnpm whose version the probe must read. */
async function withFixture(manifest, fakePnpmVersion, fn) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-im-test-'));
  const fakeBin = join(home, 'fake-bin');
  await mkdir(join(home, 'profiles', 'web', 'node_modules'), { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  if (manifest !== null) {
    await writeFile(join(home, 'profiles', 'web', 'node_modules', '.modules.yaml'), manifest);
  }
  if (process.platform === 'win32') {
    // The npm/corepack shim the probe must still decide on: only a shell can start it.
    await writeFile(join(fakeBin, 'pnpm.cmd'), `@echo ${fakePnpmVersion}\r\n`);
  } else {
    const shim = join(fakeBin, 'pnpm');
    await writeFile(shim, `#!/bin/sh\necho ${fakePnpmVersion}\n`);
    await chmod(shim, 0o755);
  }
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function runInstaller(home, args) {
  // PATH holds only the fake pnpm, so `dsh` is guaranteed absent and the installer can never
  // reach a real profile, a real pnpm, or a real install.
  const env = { ...process.env, DSH_HOME: home, PATH: join(home, 'fake-bin') };
  return spawnSync(process.execPath, [installer, ...args], { encoding: 'utf8', env });
}

// pnpm ≤ 11 writes the YAML manifest; pnpm ≥ 12 writes the same file as JSON.
const YAML_MANIFEST = 'layoutVersion: 5\npackageManager: pnpm@10.26.0\nstoreDir: /tmp/x\n';
const JSON_MANIFEST = '{\n  "hoistedDependencies": {},\n  "packageManager": "pnpm@12.21.0",\n  "storeDir": "/tmp/x"\n}\n';

test('installer refuses a profile built by another pnpm major (YAML manifest)', async () => {
  await withFixture(YAML_MANIFEST, '11.28.5', async (home) => {
    const result = runInstaller(home, ['install']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /pnpm 10\.x/);
    assert.match(result.stderr ?? '', /pnpm 11\.x/);
    assert.match(result.stderr ?? '', /node_modules/);
    assert.doesNotMatch(result.stderr ?? '', /找不到 dsh/);
  });
});

test('installer also refuses on the JSON manifest pnpm 12 writes', async () => {
  await withFixture(JSON_MANIFEST, '11.28.5', async (home) => {
    const result = runInstaller(home, ['install']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /pnpm 12\.x/);
    assert.match(result.stderr ?? '', /pnpm 11\.x/);
  });
});

test('installer stays silent on the same major and reports the missing dsh instead', async () => {
  await withFixture(YAML_MANIFEST.replace('pnpm@10.26.0', 'pnpm@11.28.5'), '11.28.5', async (home) => {
    const result = runInstaller(home, ['install']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /找不到 dsh/);
    assert.doesNotMatch(result.stderr ?? '', /很可能失败/);
  });
});

test('installer stays silent when the profile has no node_modules yet', async () => {
  await withFixture(null, '11.28.5', async (home) => {
    const result = runInstaller(home, ['install']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /找不到 dsh/);
  });
});

test('installer stays silent when the manifest cannot be parsed', async () => {
  await withFixture('layoutVersion: 5\n', '11.28.5', async (home) => {
    const result = runInstaller(home, ['install']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /找不到 dsh/);
  });
});

test('uninstall refusal speaks of 卸载, never of 安装', async () => {
  await withFixture(YAML_MANIFEST, '11.28.5', async (home) => {
    const result = runInstaller(home, ['uninstall']);
    assert.equal(result.status, 1);
    assert.match(result.stderr ?? '', /本次卸载/);
    assert.doesNotMatch(result.stderr ?? '', /本次安装/);
    assert.match(result.stderr ?? '', /remove @xmanrui\/dsh-im/);
  });
});
