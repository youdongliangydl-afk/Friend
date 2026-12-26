import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { captureProjectVerification, verifyProjectBuild } from '../src/tools/project-integration';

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
