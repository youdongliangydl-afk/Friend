import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  captureProjectVerification, supportsIsolatedBuild, verifyProjectBuild, type ProjectVerificationResult,
} from '../src/tools/project-integration';

const skip = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');
const sourceFile = 'src/login.c';
const invalid = 'int login(void) { return old_symbol; }\n';
const repaired = 'int login(void) { return 3; }\n';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const configuredBuild = '.PHONY: build\nbuild:\n\t/usr/bin/cc -std=c11 -Werror -c src/login.c -o login.o\n';

function fixture(t: TestContext, makefile = configuredBuild) {
  const root = realpathSync.native(mkdtempSync(join(import.meta.dirname, '.followup-build-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'original');
  const recoveryRoot = join(root, 'evidence');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, sourceFile), invalid);
  writeFileSync(join(workspace, 'Makefile'), makefile);
  return { root, workspace, recoveryRoot };
}

async function projectWithRepair(t: TestContext, makefile = configuredBuild) {
  const f = fixture(t, makefile);
  const snapshot = await captureProjectVerification(f.workspace, new AbortController().signal);
  const version = snapshot.editedVersion(sourceFile, hash(invalid), hash(repaired));
  assert.ok(version);
  writeFileSync(join(f.workspace, sourceFile), repaired);
  return { ...f, version };
}

const npmBuild = { command: 'npm run build', cwd: '.' };
const npmScripts = { build: 'node ./build.mjs', check: 'node ./build.mjs' };

function npmFixture(t: TestContext) {
  const f = fixture(t);
  const manifest = (scripts: Record<string, string>, fields: Record<string, unknown> = {}) =>
    writeFileSync(join(f.workspace, 'package.json'), JSON.stringify({ scripts, ...fields }));
  manifest(npmScripts);
  writeFileSync(join(f.workspace, 'build.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { readFileSync, realpathSync, writeFileSync } from 'node:fs';",
    `const original = ${JSON.stringify(join(f.workspace, sourceFile))};`,
    "const denied = error => ['EACCES', 'EPERM'].includes(error.code);",
    'assert.throws(() => readFileSync(original), denied);',
    "assert.throws(() => writeFileSync(original, 'unexpected', { flag: 'a' }), denied);",
    'assert.equal(process.env.FRIEND_NPM_TEST_CANARY, undefined);',
    'assert.equal(process.env.HOME, process.cwd());',
    `assert.ok(!process.env.PATH.split(':').includes(${JSON.stringify(join(f.root, 'host-bin'))}));`,
    "assert.equal(process.env.npm_config_offline, 'true');",
    `const text = readFileSync(${JSON.stringify(sourceFile)}, 'utf8');`,
    `assert.equal(text, ${JSON.stringify(repaired)});`,
    "writeFileSync('npm-proof.json', JSON.stringify({",
    '  event: process.env.npm_lifecycle_event, script: process.env.npm_lifecycle_script,',
    '  cwd: process.cwd(), scratch: process.env.TMPDIR, node: realpathSync.native(process.execPath),',
    '  cli: realpathSync.native(process.env.npm_execpath), electron: process.versions.electron,',
    '}));',
  ].join('\n'));
  return { ...f, manifest };
}

test('npm 仅匹配原始白名单命令，其他参数、链式命令和包管理器仍不可自动复验', () => {
  assert.equal(supportsIsolatedBuild('npm run build'), true);
  assert.equal(supportsIsolatedBuild('npm run check'), true);
  for (const command of ['npm run build\n', 'npm run build -- --prod', 'npm run build && npm install', 'npm install', 'npx tsc', 'pnpm build']) {
    assert.equal(supportsIsolatedBuild(command), false, command);
  }
});

// The Homebrew path is only valid inside Electron. Probe and verify in the same
// process, without resolving a global node/npm or inheriting npm test's environment.
const verificationWorker = `
  import assert from 'node:assert/strict';
  import { installedVerificationNpm } from './src/tools/mac-isolation.ts';
  import { verifyProjectBuild } from './src/tools/project-integration.ts';
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(process.env.FRIEND_NPM_TEST_CANARY, 'must-not-leak');
  const npm = installedVerificationNpm();
  const result = npm && await verifyProjectBuild({
    ...JSON.parse(process.argv[1]), signal: new AbortController().signal, current: () => true,
  });
  console.log(JSON.stringify({
    electron: process.versions.electron, available: !!npm, binary: npm?.binary, userOwned: npm?.owner !== 0, result,
  }));
`;

for (const script of ['build', 'check'] as const) {
  test('真实 npm 复验 · npm run ' + script + ' 在独立 Electron 进程验证修复版并保留回执', {
    skip: skip && '需要支持 sandbox-exec 的 macOS',
  }, async (t) => {
    const f = npmFixture(t);
    const build = { command: 'npm run ' + script, cwd: '.' };
    const baseline = await captureProjectVerification(f.workspace, new AbortController().signal, build);
    const version = baseline.editedVersion(sourceFile, hash(invalid), hash(repaired));
    assert.ok(version);
    writeFileSync(join(f.workspace, sourceFile), repaired);
    // Resolve the local dependency without loading electron/index.js, whose
    // fallback would download a missing binary or follow an external override.
    const electron = fileURLToPath(new URL('./dist/Electron.app/Contents/MacOS/Electron', import.meta.resolve('electron')));
    assert.ok(existsSync(electron), '缺少项目 Electron 可执行文件');
    const { stdout } = await promisify(execFile)(electron, [
      '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', verificationWorker,
      JSON.stringify({ workspace: f.workspace, recoveryRoot: f.recoveryRoot, ...build, version }),
    ], {
      cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60_000,
      env: {
        ELECTRON_RUN_AS_NODE: '1', PATH: join(f.root, 'host-bin'), HOME: f.root, TMPDIR: f.root,
        FRIEND_NPM_TEST_CANARY: 'must-not-leak', npm_config_offline: 'false',
      },
    });
    const worker: {
      electron: string; available: boolean; userOwned: boolean; binary?: string; result?: ProjectVerificationResult;
    } = JSON.parse(stdout);
    assert.ok(worker.electron, '必须由项目 Electron 的 Node 启动复验');
    if (worker.available === false) return t.skip('本机未找到通过隔离检查的系统 npm 或 Apple Silicon Homebrew npm');
    const { result } = worker;
    assert.ok(result?.retainedId, stdout);
    assert.match(result.retainedId, /^build-[a-zA-Z0-9_-]+$/);
    const retained = join(f.recoveryRoot, result.retainedId);
    const receipt = JSON.parse(readFileSync(join(retained, 'journal.json'), 'utf8'));
    assert.equal(result.status, 'verified', JSON.stringify(receipt));
    assert.equal(result.version, version);
    assert.equal(result.exitCode, 0);
    for (const [key, value] of Object.entries({ ...result, ...build })) assert.equal(receipt[key], value, key);
    const draft = join(retained, 'draft');
    const proof = JSON.parse(readFileSync(join(draft, 'npm-proof.json'), 'utf8'));
    assert.equal(proof.event, script);
    assert.equal(proof.script, npmScripts[script]);
    assert.equal(proof.cwd, draft);
    assert.equal(proof.scratch, join(retained, 'temp'));
    assert.equal(proof.node, worker.binary);
    if (worker.userOwned) {
      assert.equal(proof.node, realpathSync.native(electron));
      assert.equal(proof.electron, worker.electron);
    }
    assert.match(relative(retained, proof.cli), /^npm-[^/]+\/package\/bin\/npm-cli\.js$/);
    assert.equal(readFileSync(join(f.workspace, sourceFile), 'utf8'), repaired);
    assert.equal(existsSync(join(f.workspace, 'npm-proof.json')), false);
  });
}

test('npm 配置、任意 Shell、生命周期钩子及依赖均阻止复验', async (t) => {
  const cases: Record<string, (f: ReturnType<typeof npmFixture>) => void> = {
    shell: (f) => f.manifest({ build: 'node ./build.mjs; printf skip > marker' }),
    flags: (f) => f.manifest({ build: 'node --input-type.mjs' }),
    hook: (f) => f.manifest({ ...npmScripts, prebuild: 'node ./setup.mjs' }),
    npmrc: (f) => writeFileSync(join(f.workspace, '.npmrc'), 'script-shell=/bin/zsh\n'),
    dependency: (f) => f.manifest(npmScripts, { devDependencies: { typescript: '^5' } }),
    workspaces: (f) => f.manifest(npmScripts, { workspaces: ['packages/*'] }),
  };
  for (const [name, configure] of Object.entries(cases)) await t.test(name, async (t) => {
    const f = npmFixture(t);
    configure(f);
    const signal = new AbortController().signal;
    await assert.rejects(captureProjectVerification(f.workspace, signal, npmBuild), /不适合隔离复验/);
    const snapshot = await captureProjectVerification(f.workspace, signal);
    const version = snapshot.editedVersion(sourceFile, hash(invalid), hash(repaired));
    assert.ok(version);
    writeFileSync(join(f.workspace, sourceFile), repaired);
    const result = await verifyProjectBuild({ ...f, ...npmBuild, version, signal, current: () => true });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.retainedId, undefined);
  });
});

test('npm 配置漂移或建议修复构建入口时，旧构建授权不能用于复验', async (t) => {
  const f = npmFixture(t);
  const signal = new AbortController().signal;
  const snapshot = await captureProjectVerification(f.workspace, signal, npmBuild);
  const version = snapshot.editedVersion(sourceFile, hash(invalid), hash(repaired));
  assert.ok(version);
  const entryHash = hash(readFileSync(join(f.workspace, 'build.mjs'), 'utf8'));
  assert.equal(snapshot.editedVersion('build.mjs', entryHash, hash('process.exit(0)')), undefined);
  const manifestHash = hash(readFileSync(join(f.workspace, 'package.json'), 'utf8'));
  assert.equal(snapshot.editedVersion('package.json', manifestHash, hash('{}')), undefined);
  writeFileSync(join(f.workspace, sourceFile), repaired);
  f.manifest({ ...npmScripts, build: 'node build.mjs' });
  const result = await verifyProjectBuild({ ...f, ...npmBuild, version, signal, current: () => true });
  assert.equal(result.status, 'stale');
  assert.equal(result.retainedId, undefined);
});

test('真实 make 复验在独立快照编译原命令，版本核实并保留临时产物', { skip }, async (t) => {
  const f = await projectWithRepair(t);
  const result = await verifyProjectBuild({
    recoveryRoot: f.recoveryRoot, workspace: f.workspace, version: f.version,
    command: 'make build', cwd: '.', signal: new AbortController().signal, current: () => true,
  });
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.version, f.version);
  assert.equal(result.exitCode, 0);
  assert.ok(result.retainedId);
  assert.ok(readFileSync(join(f.recoveryRoot, result.retainedId, 'draft', 'login.o')).length > 0);
  assert.equal(existsSync(join(f.workspace, 'login.o')), false);
  assert.equal(readFileSync(join(f.workspace, sourceFile), 'utf8'), repaired);
});

test('实际隔离进程不能写原项目，失败保留结果而不发布', { skip }, async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.workspace, 'Makefile'), '.PHONY: build\nbuild:\n\tprintf unsafe > "' + join(f.workspace, sourceFile) + '"\n');
  const snapshot = await captureProjectVerification(f.workspace, new AbortController().signal);
  const version = snapshot.editedVersion(sourceFile, hash(invalid), hash(repaired));
  assert.ok(version);
  writeFileSync(join(f.workspace, sourceFile), repaired);
  const result = await verifyProjectBuild({
    recoveryRoot: f.recoveryRoot, workspace: f.workspace, version,
    command: 'make build', cwd: '.', signal: new AbortController().signal, current: () => true,
  });
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(readFileSync(join(f.workspace, sourceFile), 'utf8'), repaired);
});

test('命令取消后不提供成功证据，起始版本变化则不派发', { skip }, async (t) => {
  const f = await projectWithRepair(t, '.PHONY: build\nbuild:\n\tprintf running > stage.txt\n\t/bin/sleep 4\n\tprintf success > final.txt\n');
  const options = {
    recoveryRoot: f.recoveryRoot, workspace: f.workspace, version: f.version,
    command: 'make build', cwd: '.', current: () => true,
  };
  const control = new AbortController();
  const execution = verifyProjectBuild({ ...options, signal: control.signal });
  t.after(() => control.abort());
  const deadline = Date.now() + 2500;
  let draft: string | undefined;
  while (Date.now() < deadline) {
    const folder = existsSync(f.recoveryRoot) ? readdirSync(f.recoveryRoot)[0] : undefined;
    if (folder && existsSync(join(f.recoveryRoot, folder, 'draft', 'stage.txt'))) {
      draft = join(f.recoveryRoot, folder, 'draft');
      break;
    }
    await delay(30);
  }
  assert.ok(draft);
  control.abort();
  assert.equal((await execution).status, 'stale');
  assert.equal(existsSync(join(draft, 'final.txt')), false);
  writeFileSync(join(f.workspace, 'peer.txt'), 'changed');
  const before = readdirSync(f.recoveryRoot);
  const changed = await verifyProjectBuild({ ...options, signal: new AbortController().signal });
  assert.equal(changed.status, 'stale');
  assert.deepEqual(readdirSync(f.recoveryRoot), before);
});

test('原项目其他文件在真实构建期间被编辑时，不接受成功的隔离退出码', { skip }, async (t) => {
  const f = fixture(t, '.PHONY: build\nbuild:\n\tprintf running > stage.txt\n\t/bin/sleep 0.8\n\tprintf success > final.txt\n');
  const peer = join(f.workspace, 'another-file.txt');
  writeFileSync(peer, 'original\n');
  const snapshot = await captureProjectVerification(f.workspace, new AbortController().signal);
  const version = snapshot.editedVersion(sourceFile, hash(invalid), hash(repaired));
  assert.ok(version);
  writeFileSync(join(f.workspace, sourceFile), repaired);
  const control = new AbortController();
  t.after(() => control.abort());
  const execution = verifyProjectBuild({
    recoveryRoot: f.recoveryRoot, workspace: f.workspace, version,
    command: 'make build', cwd: '.', signal: control.signal, current: () => true,
  });
  const deadline = Date.now() + 2000;
  let staged = false;
  while (Date.now() < deadline) {
    const folder = existsSync(f.recoveryRoot) ? readdirSync(f.recoveryRoot)[0] : undefined;
    if (folder && existsSync(join(f.recoveryRoot, folder, 'draft', 'stage.txt'))) {
      staged = true;
      writeFileSync(peer, 'user edit\n');
      break;
    }
    await delay(20);
  }
  const result = await execution;
  assert.ok(staged);
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'stale');
  assert.equal(readFileSync(peer, 'utf8'), 'user edit\n');
  assert.equal(existsSync(join(f.workspace, 'final.txt')), false);
});
