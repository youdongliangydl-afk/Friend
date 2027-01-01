import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';
import { applyProjectCandidate, reviewProjectCandidate } from '../src/tools/project-candidate';
import { executeProject, projectRecovery, projectVersion, type ProjectChangeReceipt } from '../src/tools/project-integration';
import { runShell } from '../src/tools/shell';

const skip = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');
const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";

function fixture(t: TestContext) {
  const base = mkdtempSync(join(import.meta.dirname, '.project-integration-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const directory = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  const workspace = directory('report');
  const peer = directory('other/report');
  function session(root: string, name: string, guarded = true) {
    const projectExecution = guarded ? { recoveryRoot: join(base, 'recovery', name) } : undefined;
    const tools = createPiTools({ workspace: root, projectExecution, authorize: async () => true });
    return {
      projectExecution,
      async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
        const tool = tools.find((candidate) => candidate.name === name);
        assert.ok(tool, name);
        const result = await tool.execute(name + '-fixture', args, signal, undefined, undefined as never);
        return { ...result, details: result.details as PiToolReceipt };
      },
    };
  }
  return { base, workspace, peer, directory, session };
}

async function until<T>(read: () => T | undefined, timeout = 4000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw Error('Timed out waiting for the real command to enter its draft');
}

const change = (result: { details: PiToolReceipt }) =>
  result.details.projectChange as ProjectChangeReceipt;

test('independent project progresses while shell and file edits overlap in the same project', { skip }, async (t) => {
  const { workspace, peer, session } = fixture(t);
  const shared = join(workspace, 'source.txt');
  writeFileSync(shared, 'user opening edit\ncomponent=0\n');
  const coding = session(workspace, 'coding');
  const editing = session(workspace, 'editing');
  const independent = session(peer, 'independent');
  const promise = coding.call('run_shell', { command: "printf 'shell candidate\\n' > source.txt; sleep 0.8; printf done > pending.txt" });
  const recoveryRoot = coding.projectExecution!.recoveryRoot;
  const candidate = await until(() => {
    if (!existsSync(recoveryRoot)) return;
    const directory = readdirSync(recoveryRoot).find((name) => name.startsWith('change-'));
    const file = directory && join(recoveryRoot, directory, 'draft', 'source.txt');
    if (file && existsSync(file) && readFileSync(file, 'utf8') === 'shell candidate\n') return file;
  });
  assert.equal(readFileSync(shared, 'utf8'), 'user opening edit\ncomponent=0\n');
  let settled = false;
  void promise.then(() => { settled = true; });
  const write = await editing.call('edit', { path: 'source.txt', oldText: 'component=0', newText: 'component=1' });
  assert.equal(write.details.status, 'ok');
  writeFileSync(shared, 'user opening edit\ncomponent=1\nconcurrent editor line\n');
  const next = await independent.call('run_shell', { command: 'printf independent > result.txt' });
  assert.equal(next.details.status, 'ok', next.content[0]?.type === 'text' ? next.content[0].text : undefined);
  assert.equal(settled, false);
  const result = await promise;
  assert.equal(result.details.status, 'conflict', result.content[0]?.type === 'text' ? result.content[0].text : undefined);
  assert.equal(change(result).status, 'conflict');
  assert.equal(readFileSync(shared, 'utf8'), 'user opening edit\ncomponent=1\nconcurrent editor line\n');
  assert.equal(readFileSync(join(peer, 'result.txt'), 'utf8'), 'independent');
  assert.equal(readFileSync(candidate, 'utf8'), 'shell candidate\n');
  assert.match(change(result).changes.find((item) => item.path === 'source.txt')?.patch ?? '', /-user opening edit/);
  assert.equal(existsSync(join(workspace, 'pending.txt')), false);
  const restored = await projectRecovery(coding.projectExecution!, workspace);
  assert.equal(restored[0].status, 'conflict');
  assert.equal(restored[0].recovery, change(result).recovery);
  assert.deepEqual(await projectRecovery(editing.projectExecution!, workspace), []);
  assert.deepEqual(await projectRecovery(coding.projectExecution!, peer), []);
});

test('publishes binary and text from the non-Git draft, then binds tests only to the current integrated version', { skip }, async (t) => {
  const { workspace, session } = fixture(t);
  const coding = session(workspace, 'coding');
  mkdirSync(join(workspace, 'inner'));
  writeFileSync(join(workspace, 'inner', 'engine.txt'), 'user edit\nversion=before\n');
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: "grep -q '^version=after$' inner/engine.txt && test -s inner/out/report.bin" } }));
  const merge = await coding.call('run_shell', {
    cwd: 'inner',
    command: "printf 'user edit\\nversion=after\\n' > engine.txt; mkdir out; printf '\\000\\001' > out/report.bin",
  });
  assert.equal(merge.details.status, 'ok', merge.content[0]?.type === 'text' ? merge.content[0].text : undefined);
  const merged = change(merge);
  assert.equal(merged.status, 'integrated');
  assert.equal(merged.integratedVersion, await projectVersion(workspace));
  assert.match(merged.changes.find((item) => item.path === 'inner/engine.txt')?.patch ?? '', /-version=before\n\+version=after/);
  assert.equal(readFileSync(join(merged.recovery!, 'before', 'inner', 'engine.txt'), 'utf8'), 'user edit\nversion=before\n');
  assert.deepEqual(readFileSync(join(workspace, 'inner', 'out', 'report.bin')), Buffer.from([0, 1]));
  const tested = await coding.call('run_tests');
  assert.equal(tested.details.status, 'ok', tested.content[0]?.type === 'text' ? tested.content[0].text : undefined);
  assert.equal(tested.details.projectTestVersion, merged.integratedVersion);
  writeFileSync(join(workspace, 'inner', 'engine.txt'), 'user edit\nversion=after\nlate editor line\n');
  assert.notEqual(await projectVersion(workspace), tested.details.projectTestVersion);
  const verifiedAgain = await coding.call('run_tests');
  assert.equal(verifiedAgain.details.status, 'ok');
  assert.notEqual(verifiedAgain.details.projectTestVersion, tested.details.projectTestVersion);
});

test('sandbox blocks writes through source paths, external symlinks and hardlinks; ordinary run_shell retains its original cwd', { skip }, async (t) => {
  const { workspace, peer, session } = fixture(t);
  const target = join(workspace, 'original.txt');
  const other = join(peer, 'another.txt');
  writeFileSync(target, 'preserved original');
  writeFileSync(other, 'preserved other');
  symlinkSync(other, join(workspace, 'alias.txt'));
  const coding = session(workspace, 'protected');
  const result = await coding.call('run_shell', { command: `printf changed > ${quote(target)}` });
  assert.notEqual(result.details.status, 'ok');
  const viaLink = await coding.call('run_shell', { command: 'printf changed > alias.txt' });
  assert.notEqual(viaLink.details.status, 'ok');
  const hardlink = await coding.call('run_shell', { command: `ln ${quote(target)} hardlink.txt && printf changed > hardlink.txt` });
  assert.notEqual(hardlink.details.status, 'ok');
  assert.equal(readFileSync(target, 'utf8'), 'preserved original');
  assert.equal(readFileSync(other, 'utf8'), 'preserved other');
  const ordinary = session(workspace, 'ordinary', false);
  assert.equal((await ordinary.call('run_shell', { command: `printf ordinary > ${quote(target)}` })).details.status, 'ok');
  assert.equal(readFileSync(target, 'utf8'), 'ordinary');
});

test('a conflicting deletion and a cancelled command leave recoverable candidate evidence', { skip }, async (t) => {
  const { workspace, session } = fixture(t);
  const coding = session(workspace, 'coding');
  const file = join(workspace, 'private-notes.txt');
  writeFileSync(file, 'untouched');
  const deletion = await coding.call('run_shell', { command: 'rm private-notes.txt' });
  assert.equal(deletion.details.status, 'conflict');
  assert.equal(readFileSync(file, 'utf8'), 'untouched');
  const controller = new AbortController();
  const working = coding.call('run_shell', { command: 'printf partial > pending.txt; sleep 10' }, controller.signal);
  const root = coding.projectExecution!.recoveryRoot;
  // Shell redirection creates the file before printf has written the recoverable bytes.
  await until(() => readdirSync(root).find((name) => {
    const pending = join(root, name, 'draft', 'pending.txt');
    return existsSync(pending) && readFileSync(pending, 'utf8') === 'partial';
  }));
  controller.abort();
  const stopped = await working;
  assert.equal(stopped.details.status, 'cancelled');
  assert.equal(change(stopped).status, 'retained');
  assert.equal(existsSync(join(workspace, 'pending.txt')), false);
  assert.equal(readFileSync(join(change(stopped).recovery!, 'draft', 'pending.txt'), 'utf8'), 'partial');
  assert.deepEqual((await projectRecovery(coding.projectExecution!, workspace)).map((entry) => entry.status), ['retained', 'conflict']);
});


test('a managed shell cannot replace staged or unstaged user Git edits, while clean files and read-only Git inspection work', { skip }, async (t) => {
  const { workspace, session, directory } = fixture(t);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', workspace, ...args], { stdio: 'ignore' });
  const emptyHooks = directory('no-hooks');
  git('init', '--quiet');
  for (const file of ['clean.txt', 'staged.txt', 'unsaved.txt']) writeFileSync(join(workspace, file), 'committed data');
  git('add', 'clean.txt', 'staged.txt', 'unsaved.txt');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${emptyHooks}`, 'commit', '-qm', 'synthetic baseline');
  writeFileSync(join(workspace, 'staged.txt'), 'user staged');
  git('add', 'staged.txt');
  writeFileSync(join(workspace, 'unsaved.txt'), 'user unstaged');
  writeFileSync(join(workspace, 'untracked.txt'), 'user untracked');
  const coding = session(workspace, 'coding');
  for (const path of ['staged.txt', 'unsaved.txt', 'untracked.txt']) {
    const before = readFileSync(join(workspace, path), 'utf8');
    const result = await coding.call('run_shell', { command: `printf candidate > ${path}` });
    assert.equal(result.details.status, 'conflict', result.content[0]?.type === 'text' ? result.content[0].text : undefined);
    assert.equal(readFileSync(join(workspace, path), 'utf8'), before);
    assert.equal(readFileSync(join(change(result).recovery!, 'draft', path), 'utf8'), 'candidate');
  }
  const added = await coding.call('run_shell', { command: 'printf independent > new.txt' });
  assert.equal(added.details.status, 'ok');
  for (const path of ['staged.txt', 'unsaved.txt']) {
    rmSync(join(workspace, path));
    if (path === 'staged.txt') git('add', '-u', '--', path);
    const priorIndex = readFileSync(join(workspace, '.git', 'index'));
    const restored = await coding.call('run_shell', { command: `printf candidate > ${path}` });
    assert.equal(restored.details.status, 'conflict');
    assert.equal(existsSync(join(workspace, path)), false);
    assert.equal(readFileSync(join(change(restored).recovery!, 'draft', path), 'utf8'), 'candidate');
    assert.deepEqual(readFileSync(join(workspace, '.git', 'index')), priorIndex);
  }
  const index = readFileSync(join(workspace, '.git', 'index'));
  const merged = await coding.call('run_shell', { command: 'git rev-parse --verify HEAD && printf candidate > clean.txt' });
  assert.equal(merged.details.status, 'ok', merged.content[0]?.type === 'text' ? merged.content[0].text : undefined);
  assert.equal(readFileSync(join(workspace, 'clean.txt'), 'utf8'), 'candidate');
  assert.deepEqual(readFileSync(join(workspace, '.git', 'index')), index);
});


test('linked Git worktree binds the actual branch and guards clean and modified files through its own index', { skip }, async (t) => {
  const { base, workspace, session, directory } = fixture(t);
  const git = (root: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', root, ...args], { stdio: 'ignore' });
  git(workspace, 'init', '--quiet');
  writeFileSync(join(workspace, 'tracked.txt'), 'baseline');
  git(workspace, 'add', 'tracked.txt');
  git(workspace, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'synthetic baseline');
  const linked = join(base, 'linked-worktree');
  git(workspace, 'worktree', 'add', '-qb', 'worktree-first', linked);
  const first = await projectVersion(linked);
  git(linked, 'switch', '-qc', 'worktree-second');
  assert.notEqual(await projectVersion(linked), first);
  const controller = session(linked, 'linked');
  const allowed = await controller.call('run_shell', { command: 'printf new > tracked.txt' });
  assert.equal(allowed.details.status, 'ok', allowed.content[0]?.type === 'text' ? allowed.content[0].text : undefined);
  assert.equal(readFileSync(join(linked, 'tracked.txt'), 'utf8'), 'new');
  assert.equal(readFileSync(join(workspace, 'tracked.txt'), 'utf8'), 'baseline');
  const held = await controller.call('run_shell', { command: 'printf overwrite > tracked.txt' });
  assert.equal(held.details.status, 'conflict');
  assert.equal(readFileSync(join(linked, 'tracked.txt'), 'utf8'), 'new');
  const binding = { execution: controller.projectExecution!, workspace: linked, receipt: change(held), current: () => true };
  const review = reviewProjectCandidate(binding, 'tracked.txt');
  const restored = await projectRecovery(controller.projectExecution!, linked);
  assert.ok(restored.every(row => !('worktree' in row)));
  git(linked, 'switch', '-qc', 'worktree-third');
  assert.equal(readFileSync(join(linked, 'tracked.txt'), 'utf8'), 'new');
  assert.throws(() => reviewProjectCandidate(binding, 'tracked.txt'), /工作树/);
  assert.throws(() => applyProjectCandidate(binding, { path: 'tracked.txt', revision: review.revision, action: 'merge' }), /工作树/);
  assert.equal(readFileSync(join(linked, 'tracked.txt'), 'utf8'), 'new');
  const external = join(workspace, '.git', 'worktrees', 'linked-worktree', 'HEAD');
  const readFromShell = await controller.call('run_shell', { command: `cat ${quote(external)}` });
  assert.notEqual(readFromShell.details.status, 'ok', 'ordinary project command must keep the original read scope');
  const forged = directory('unregistered');
  writeFileSync(join(forged, '.git'), readFileSync(join(linked, '.git')));
  await assert.rejects(projectVersion(forged), /工作树登记与当前项目不匹配/);
});

test('late user edits between Git/approval checks and publication keep the entire candidate out of the live tree', { skip }, async (t) => {
  const { base, workspace } = fixture(t);
  const userPath = join(workspace, 'source.txt');
  writeFileSync(userPath, 'before authorization');
  const signal = new AbortController().signal;
  const execution = { recoveryRoot: join(base, 'recover-during-approval') };
  const result = await executeProject(execution, workspace, signal,
    (sandbox) => runShell({ root: sandbox.draft, projectSandbox: sandbox, command: 'cat source.txt > result.txt', signal }),
    (response) => !('blocked' in response) && response.exitCode === 0,
    async (changed) => {
      assert.equal(changed, true);
      writeFileSync(userPath, 'user edit during final authorization');
      return true;
    },
  );
  assert.equal(result.change.status, 'conflict');
  assert.equal(readFileSync(userPath, 'utf8'), 'user edit during final authorization');
  assert.equal(existsSync(join(workspace, 'result.txt')), false);
  assert.equal(readFileSync(join(result.change.recovery!, 'draft', 'result.txt'), 'utf8'), 'before authorization');
  const readOnly = await executeProject(execution, workspace, signal,
    (sandbox) => runShell({ root: sandbox.draft, projectSandbox: sandbox, command: 'test -s source.txt', signal }),
    (response) => !('blocked' in response) && response.exitCode === 0,
    async (changed) => {
      assert.equal(changed, false);
      writeFileSync(userPath, 'another user edit in the test window');
      return true;
    },
  );
  assert.equal(readOnly.change.status, 'conflict');
  assert.equal(readOnly.change.integratedVersion, undefined);
});
