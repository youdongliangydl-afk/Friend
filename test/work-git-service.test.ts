import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { desktopWorkGit } from '../src/pi/desktop-work-git';
import type { Session } from '../src/pi/shared';
import { runWorkGit, type WorkGitRequest, type WorkGitResult } from '../src/pi/work-git';

function repository(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-git-service-')));
  const root = join(dir, 'project');
  mkdirSync(root);
  const home = join(dir, 'home');
  mkdirSync(home);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
  const raw = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  raw('init', '--quiet', '-b', 'main');
  raw('config', 'user.name', 'Tester');
  raw('config', 'user.email', 'tester@example.invalid');
  const write = (name: string, value: string) => writeFileSync(join(root, name), value);
  const hook = (name: string, script: string) => writeFileSync(join(root, '.git', 'hooks', name), '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
  const commit = (text = 'base', file = 'a') => {
    write(file, text + '\n');
    raw('add', '--', file);
    raw('commit', '-qm', text);
    return raw('rev-parse', 'HEAD');
  };
  const run = (request: WorkGitRequest) => runWorkGit(root, request);
  const status = async () => success(await run({ op: 'status' }), 'status').status;
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import {runGit} from './src/cli/git.ts';process.exitCode=await runGit(process.argv.slice(1))", '--', '--cwd', root, ...args], { env, encoding: 'utf8' });
  return { root, dir, raw, write, hook, commit, run, status, cli };
}

function success<Op extends Exclude<WorkGitResult, {ok:false}>['op']>(result: WorkGitResult, op: Op) {
  assert(result.ok, JSON.stringify(result));
  assert.equal(result.op, op);
  return result as Extract<WorkGitResult, {ok:true; op:Op}> extends never
    ? Extract<WorkGitResult, {output:string}> : Extract<WorkGitResult, {ok:true; op:Op}>;
}

test('history pages cover shared parents, remote-only refs, tags and detached HEAD without switching or writing the index', async t => {
  const { root, raw, run, commit } = repository(t);
  assert.deepEqual(success(await run({ op: 'history' }), 'history').commits, []);
  const initial = commit();
  raw('switch', '-qc', 'other');
  const other = commit('other');
  raw('switch', '-q', '--detach', initial);
  const remote = commit('remote');
  raw('update-ref', 'refs/remotes/origin/other', remote);
  raw('switch', '-q', '--detach', initial);
  const tagged = commit('tagged');
  raw('tag', '-a', 'release', '-m', 'label');
  raw('switch', '-q', '--detach', initial);
  const detached = commit('detached');
  const before = readFileSync(join(root, '.git/index'));
  const commits = [];
  let cursor: string | undefined;
  do {
    const page = success(await run({ op: 'history', limit: 2, cursor }), 'history');
    commits.push(...page.commits);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.deepEqual(commits.map(item => item.hash).sort(), [initial, other, remote, tagged, detached].sort());
  assert.deepEqual(commits.find(item => item.hash === tagged)?.refs, ['release']);
  assert.deepEqual(commits.find(item => item.hash === remote)?.refs, ['origin/other']);
  for (const hash of [initial, other, remote, tagged, detached]) {
    const detail = success(await run({ op: 'commit-diff', hash }), 'commit-diff');
    assert.deepEqual(detail.files, ['a']);
    assert.equal(detail.commit.author, 'Tester');
    assert(detail.patch.includes('+' + detail.commit.subject));
  }
  assert.equal(raw('rev-parse', 'HEAD'), detached);
  assert.deepEqual(readFileSync(join(root, '.git/index')), before);
  const page = success(await run({ op: 'history', limit: 1 }), 'history');
  raw('tag', 'extra', initial);
  const stale = await run({ op: 'history', cursor: page.nextCursor! });
  assert(!stale.ok && stale.code === 'stale');
  for (const request of [{ op: 'history', limit: -1 }, { op: 'history', cursor: 'stale' }, { op: 'commit-diff', hash: '--all' }] as const)
    assert.equal((await run(request)).ok, false);
});

test('merge commits show the first-parent change, preserve odd names, and exclude unreachable objects', async t => {
  const { raw, run, commit } = repository(t);
  const base = commit();
  raw('switch', '-qc', 'side');
  commit('feature', 'x\twith\nnewline');
  raw('switch', '-q', 'main');
  commit('main');
  raw('merge', '--quiet', '--no-ff', '-m', 'merge', 'side');
  const merged = raw('rev-parse', 'HEAD');
  const detail = success(await run({ op: 'commit-diff', hash: merged }), 'commit-diff');
  assert.deepEqual(detail.files, ['x\twith\nnewline']);
  assert.match(detail.patch, /\+feature/);
  assert.doesNotMatch(detail.patch, /\+main/);
  raw('switch', '-q', '--detach', base);
  const abandoned = commit('discarded');
  raw('switch', '-q', 'main');
  assert.equal((await run({ op: 'commit-diff', hash: abandoned })).ok, false);
});

test('staging is literal and file-scoped, preserves unstaged bytes, and refuses stale or duplicate writes', async t => {
  const { root, raw, write, status, run } = repository(t);
  write('a', 'first\nsecond\n');
  write('b', 'b\n');
  write(':(glob)*', 'literal\n');
  assert.deepEqual((await status()).changes.find(item => item.path === 'a')?.unstaged, { added: 2, deleted: 0 });
  success(await run({ op: 'stage', paths: [':(glob)*'] }), 'stage');
  assert.equal(raw('diff', '--cached', '--name-only'), ':(glob)*');
  success(await run({ op: 'unstage', paths: [':(glob)*'] }), 'unstage');
  assert.equal(readFileSync(join(root, ':(glob)*'), 'utf8'), 'literal\n');
  const expectedVersion = (await status()).version;
  write('a', 'replacement\n');
  const stale = await run({ op: 'stage', paths: ['a'], expectedVersion });
  assert(!stale.ok && stale.code === 'stale');
  const fresh = (await status()).version;
  const pair = await Promise.all(['a', 'b'].map(path => run({ op: 'stage', paths: [path], expectedVersion: fresh })));
  assert.equal(pair.filter(item => item.ok).length, 1);
  assert.equal(pair.filter(item => !item.ok && item.code === 'stale').length, 1);
  success(await run({ op: 'stage', paths: ['a'] }), 'stage');
  write('a', 'newer\n');
  const diff = success(await run({ op: 'diff', path: 'a' }), 'diff').diff;
  const both = diff.status.changes.find(item => item.path === 'a')!;
  assert.deepEqual(both.staged, { added: 1, deleted: 0 });
  assert.deepEqual(both.unstaged, { added: 1, deleted: 1 });
  assert.match(diff.staged, /\+replacement/);
  assert.match(diff.unstaged, /\+newer/);
  success(await run({ op: 'unstage', paths: ['a'] }), 'unstage');
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'newer\n');
  for (const path of ['.', '..', '../outside', '.git/config', root]) assert.equal((await run({ op: 'stage', paths: [path] })).ok, false);
});

test('branch creation, atomic create-and-switch and isolated linked trees protect working files and occupied branches', async t => {
  const { root, dir, commit, run, raw, write, status } = repository(t);
  const first = commit();
  commit('second');
  success(await run({ op: 'branch-create', name: 'cli', from: first }), 'branch-create');
  assert.equal((await status()).branch, 'main');
  success(await run({ op: 'branch-create', name: 'new', switchTo: true }), 'branch-create');
  assert.equal((await status()).branch, 'new');
  success(await run({ op: 'branch-switch', name: 'main' }), 'branch-switch');
  write('untracked', 'stay');
  for (const request of [{ op: 'branch-switch', name: 'cli' }, { op: 'branch-create', name: 'blocked', switchTo: true }] as const)
    assert.equal((await run(request)).ok, false);
  assert.equal(raw('branch', '--list', 'blocked'), '');
  const worktree = success(await run({ op: 'worktree-add', path: '../review', newBranch: 'review', from: first }), 'worktree-add');
  assert.equal(worktree.worktreePath, join(dir, 'review'));
  assert.equal(readFileSync(join(dir, 'review', 'a'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(root, 'untracked'), 'utf8'), 'stay');
  assert.equal(existsSync(join(dir, 'review', 'untracked')), false);
  assert.equal((await run({ op: 'worktree-add', path: '../review', newBranch: 'other' })).ok, false);
  assert.equal((await run({ op: 'worktree-add', path: 'nested', newBranch: 'nested' })).ok, false);
  assert.equal((await run({ op: 'worktree-add', path: '../occupied', branch: 'review' })).ok, false);
  rmSync(join(root, 'untracked'));
  assert.equal((await run({ op: 'branch-switch', name: 'review' })).ok, false);
  assert.equal((await status()).branch, 'main');
  assert.equal(success(await run({ op: 'worktrees' }), 'worktrees').worktrees.length, 2);
});

test('local reads neither execute filters, hooks nor contact an unavailable remote', async t => {
  const { root, raw, write, hook, run, commit } = repository(t);
  const hash = commit();
  raw('remote', 'add', 'origin', join(root, 'unavailable.git'));
  raw('config', 'core.fsmonitor', 'touch fsmonitor');
  raw('config', 'diff.external', 'touch external');
  raw('config', 'filter.custom.clean', 'touch clean && cat');
  raw('config', 'filter.custom.process', 'touch process && exit 1');
  raw('config', 'diff.custom.textconv', 'touch textconv');
  hook('post-index-change', 'touch changed');
  write('.gitattributes', 'a filter=custom diff=custom\n');
  write('a', 'new bytes\n');
  success(await run({ op: 'history' }), 'history');
  success(await run({ op: 'commit-diff', hash }), 'commit-diff');
  success(await run({ op: 'branches' }), 'branches');
  for (const request of [{ op: 'status' }, { op: 'diff' }] as const) {
    const outcome = await run(request);
    assert(!outcome.ok && outcome.code === 'git-failed', JSON.stringify(outcome));
  }
  for (const file of ['clean', 'process', 'external', 'fsmonitor', 'changed', 'textconv']) assert.equal(existsSync(join(root, file)), false, file);
  write('.gitattributes', '');
  const preview = success(await run({ op: 'push-preview', remote: 'origin', branch: 'main' }), 'push-preview');
  assert.equal(preview.preview.head, hash);
});

test('hook content is reviewed per action and a rejected script keeps the staged data available', async t => {
  const { root, run, raw, write, hook, status } = repository(t);
  write('a', 'value\n');
  success(await run({ op: 'stage', paths: ['a'] }), 'stage');
  hook('pre-commit', 'echo first >&2; exit 1');
  const reviewed = await status();
  assert.match(reviewed.hooks![0].script, /first/);
  const denied = await run({ op: 'commit', message: 'denied' });
  assert(!denied.ok && denied.message.includes('pre-commit'));
  hook('pre-commit', 'echo changed >&2; exit 1');
  const stale = await run({ op: 'commit', message: 'stale', allowHooks: true, expectedVersion: reviewed.version });
  assert(!stale.ok && stale.code === 'stale');
  const rejected = await run({ op: 'commit', message: 'try', allowHooks: true, expectedVersion: (await status()).version });
  assert(!rejected.ok && rejected.message.includes('changed'));
  assert.equal(raw('diff', '--cached', '--name-only'), 'a');
  hook('pre-commit', 'echo approved >&2');
  write('a', 'newer\n');
  const successCommit = success(await run({ op: 'commit', message: 'done', allowHooks: true }), 'commit');
  assert.match(successCommit.output, /approved/);
  assert.equal(raw('show', 'HEAD:a'), 'value');
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'newer\n');
  const external = join(root, '..', 'external-hook');
  writeFileSync(external, '#!/bin/sh\necho private-hook-content\n', { mode: 0o755 });
  symlinkSync(external, join(root, '.git/hooks/commit-msg'));
  const symlinked = await status();
  assert.equal(symlinked.hooks?.find(h => h.name === 'commit-msg')?.script, '');
  assert.doesNotMatch(JSON.stringify(symlinked), /private-hook-content/);
  success(await run({ op: 'stage', paths: ['a'] }), 'stage');
  assert.equal((await run({ op: 'commit', message: 'do not run', allowHooks: true })).ok, false);
  assert.equal(raw('log', '-1', '--format=%s'), 'done');
});

test('desktop executes reviewed ordinary local Git writes without a native prompt', async t => {
  const { root, raw, write, commit, dir } = repository(t);
  const base = commit();
  const session = { id: 's', kind: 'chat', workspace: root, permission: 'allPermissions' } as Session;
  const invoke = desktopWorkGit({
    session: () => session,
    canChange: () => true,
    confirm: async () => assert.fail('Ordinary local Git writes should require no extra confirmation'),
    execute: runWorkGit,
  });
  const review = async () => success(await invoke('s', { op: 'status' }), 'status').status.version;
  write('a', 'reviewed change\n');
  success(await invoke('s', { op: 'stage', paths: ['a'], expectedVersion: await review() }), 'stage');
  success(await invoke('s', { op: 'unstage', paths: ['a'], expectedVersion: await review() }), 'unstage');
  success(await invoke('s', { op: 'stage', paths: ['a'], expectedVersion: await review() }), 'stage');
  const request = { op: 'commit', message: 'reviewed', expectedVersion: await review() } as const;
  success(await invoke('s', request), 'commit');
  const repeat = await invoke('s', request);
  assert(!repeat.ok && repeat.code === 'stale');
  assert.equal(raw('log', '-1', '--format=%s'), 'reviewed');
  assert.equal(raw('show', 'HEAD:a'), 'reviewed change');
  success(await invoke('s', { op: 'branch-create', name: 'review', switchTo: true, expectedVersion: await review() }), 'branch-create');
  assert.equal(raw('branch', '--show-current'), 'review');
  success(await invoke('s', { op: 'branch-switch', name: 'main', expectedVersion: await review() }), 'branch-switch');
  assert.equal(raw('branch', '--show-current'), 'main');
  const result = success(await invoke('s', { op: 'worktree-add', path: '../new', newBranch: 'new', from: base, expectedVersion: await review() }), 'worktree-add');
  assert.equal(result.worktreePath, join(dir, 'new'));
  assert.equal(readFileSync(join(dir, 'new', 'a'), 'utf8'), 'base\n');
});

test('desktop commit prompts once for executable hooks and a changed hook cannot use the earlier decision', async t => {
  const { root, raw, write, hook, commit } = repository(t);
  commit();
  write('a', 'new\n');
  raw('add', 'a');
  hook('pre-commit', 'echo first > hook-result');
  const session = { id: 's', kind: 'chat', workspace: root, permission: 'allPermissions' } as Session;
  const prompts: string[] = [];
  let replace = true;
  const invoke = desktopWorkGit({
    session: () => session,
    canChange: () => true,
    confirm: async (title, detail) => {
      prompts.push(title + detail);
      if (replace) hook('pre-commit', 'echo changed > hook-result');
      return true;
    },
    execute: runWorkGit,
  });
  const request = async () => ({ op: 'commit', message: 'local', allowHooks: true,
    expectedVersion: success(await invoke('s', { op: 'status' }), 'status').status.version } as const);
  const changedRequest = await request();
  const denied = await invoke('s', { ...changedRequest, allowHooks: false });
  assert(!denied.ok && denied.code === 'invalid-request');
  assert.equal(prompts.length, 0);
  const stale = await invoke('s', changedRequest);
  assert(!stale.ok && stale.code === 'stale');
  assert.equal(existsSync(join(root, 'hook-result')), false);
  replace = false;
  const current = await request();
  success(await invoke('s', current), 'commit');
  assert.equal((await invoke('s', current)).ok, false);
  assert.equal(readFileSync(join(root, 'hook-result'), 'utf8'), 'changed\n');
  assert.equal(prompts.length, 2);
  assert(prompts.every(prompt => prompt.includes('pre-commit')));
});

test('desktop preserves review of configured Git signing before launching its program', async t => {
  const { root, dir, raw, write, commit } = repository(t);
  const initial = commit();
  const signer = join(dir, 'signer');
  writeFileSync(signer, '#!/bin/sh\ntouch signer-ran\nexit 1\n', { mode: 0o755 });
  raw('config', 'gpg.program', signer);
  raw('config', 'commit.gpgSign', 'true');
  write('a', 'staged\n');
  raw('add', 'a');
  const prompts: string[] = [];
  const invoke = desktopWorkGit({
    session: () => ({ id: 's', kind: 'chat', workspace: root, permission: 'allPermissions' }) as Session,
    canChange: () => true,
    confirm: async (_, detail) => { prompts.push(detail); return false; },
    execute: runWorkGit,
  });
  const { version } = success(await invoke('s', { op: 'status' }), 'status').status;
  const denied = await invoke('s', { op: 'commit', message: 'signed', expectedVersion: version });
  assert(!denied.ok && denied.code === 'cancelled');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Git 签名/);
  assert.equal(existsSync(join(root, 'signer-ran')), false);
  assert.equal(raw('rev-parse', 'HEAD'), initial);
});

test('preview binds the local target and tip, push checks the real remote, and never follows tags or overwrites another branch', async t => {
  const { raw, dir, commit, run, status } = repository(t);
  const remote = join(dir, 'remote.git');
  raw('init', '--quiet', '--bare', remote);
  raw('remote', 'add', 'origin', remote);
  raw('config', 'push.followTags', 'true');
  const base = commit();
  raw('tag', '-a', 'private', '-m', 'local');
  raw('branch', 'other');
  const push = { op: 'push', remote: 'origin', branch: 'main' } as const;
  const preview = async () => success(await run({ ...push, op: 'push-preview' }), 'push-preview').preview;
  const first = await preview();
  assert.equal(first.remoteHead, null);
  assert.equal(first.statusVersion, (await status()).version);
  assert.deepEqual(first.commits.map(item => item.hash), [base]);
  assert.equal((await run({ ...push, expectedVersion: first.statusVersion })).ok, false);
  success(await run({ ...push, expectedVersion: first.version }), 'push');
  assert.equal(raw('--git-dir', remote, 'show-ref'), base + ' refs/heads/main');
  const next = commit('next');
  const second = await preview();
  assert.equal(second.remoteHead, base);
  assert.deepEqual(second.commits.map(item => item.hash), [next]);
  raw('remote', 'set-url', '--push', 'origin', join(dir, 'different.git'));
  const changed = await run({ ...push, expectedVersion: second.version });
  assert(!changed.ok && changed.code === 'stale');
  raw('remote', 'set-url', '--push', 'origin', remote);
  const before = await preview();
  raw('--git-dir', remote, 'update-ref', '-d', 'refs/heads/main');
  const missing = await run({ ...push, expectedVersion: before.version });
  assert(!missing.ok && missing.code === 'stale');
  assert.equal(raw('--git-dir', remote, 'branch', '--list'), '');
  raw('--git-dir', remote, 'update-ref', 'refs/heads/main', base);
  success(await run({ ...push, expectedVersion: before.version }), 'push');
  assert.equal(raw('--git-dir', remote, 'show-ref'), next + ' refs/heads/main');
});

test('desktop confirmation is invalidated when an active task appears during repository revalidation', async t => {
  const { root, raw, commit } = repository(t);
  commit();
  const session = { id: 's', kind: 'chat', workspace: root } as Session;
  let checks = 0;
  const invoke = desktopWorkGit({
    session: () => session,
    canChange: () => ++checks < 4,
    confirm: async () => true,
    execute: runWorkGit,
  });
  const status = success(await invoke('s', { op: 'status' }), 'status').status;
  const result = await invoke('s', { op: 'branch-create', switchTo: true, name: 'busy', expectedVersion: status.version });
  assert(!result.ok && result.code === 'stale');
  assert.equal(raw('branch', '--list', 'busy'), '');
});

test('CLI interoperates with native staging, commit hooks, branch and worktree commands in an isolated home', t => {
  const { raw, cli, hook, write, dir } = repository(t);
  const command = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  write('a', 'base\n');
  assert.equal(command('status').status.changes[0].path, 'a');
  assert.equal(command('stage', '--', 'a').ok, true);
  assert.equal(raw('diff', '--cached', '--name-only'), 'a');
  hook('pre-commit', 'echo ran >&2');
  const denied = cli('commit', '--message', 'first');
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /pre-commit/);
  assert.match(command('--allow-hooks', 'commit', '--message', 'first').output, /ran/);
  assert.equal(command('branch-create', 'second', '--from', 'main').ok, true);
  assert.equal(raw('branch', '--show-current'), 'main');
  assert.equal(command('branch-switch', 'second').ok, true);
  assert.equal(command('branches').branches.find((branch: { current: boolean }) => branch.current).name, 'second');
  assert.equal(command('worktree-add', '../copy', '--new-branch', 'copy', '--from', 'main').worktreePath, join(dir, 'copy'));
  assert.equal(command('worktrees').worktrees.length, 2);
  assert.equal(cli('--allow-hooks', 'status').status, 2);
});

test('shallow local history stops at the available boundary without fabricating a root diff', async t => {
  const { root, dir, commit, raw } = repository(t);
  commit();
  const tip = commit('tip');
  const clone = join(dir, 'shallow');
  raw('clone', '--depth=1', '--quiet', 'file://' + root, clone);
  const page = success(await runWorkGit(clone, { op: 'history' }), 'history');
  assert.deepEqual(page.commits.map(c => c.hash), [tip]);
  const detail = await runWorkGit(clone, { op: 'commit-diff', hash: tip });
  assert(!detail.ok && detail.message.includes('浅克隆'), JSON.stringify(detail));
});

test('local preview redacts credentials, refuses multiple push URLs and never contacts the server', async t => {
  const { commit, raw, run } = repository(t);
  commit();
  raw('remote', 'add', 'origin', 'https://example.invalid/repo');
  raw('remote', 'set-url', '--push', 'origin', 'https://user:mock-secret@example.invalid/team.git?token=private');
  const request = { op: 'push-preview', remote: 'origin', branch: 'main' } as const;
  const preview = success(await run(request), 'push-preview').preview;
  assert.match(preview.url, /example.invalid\/team.git/);
  assert.doesNotMatch(JSON.stringify(preview), /mock-secret|private/);
  raw('remote', 'set-url', '--add', '--push', 'origin', 'https://other.invalid/team.git');
  assert.equal((await run(request)).ok, false);
});

test('UI preview must cover the reviewed hook bytes and a declined native prompt does not run a hook', async t => {
  const { root, raw, commit, dir, hook } = repository(t);
  commit();
  const remote = join(dir, 'bare.git');
  raw('init', '--quiet', '--bare', remote);
  raw('remote', 'add', 'origin', remote);
  const prompts: string[] = [];
  const invoke = desktopWorkGit({
    session: () => ({ id: 's', kind: 'chat', workspace: root }) as Session,
    canChange: () => true,
    confirm: async (title, detail) => { prompts.push(title + detail); return false; },
    execute: runWorkGit,
  });
  const request = { op: 'push-preview', remote: 'origin', branch: 'main' } as const;
  success(await invoke('s', { op: 'status' }), 'status');
  hook('pre-push', 'touch ran');
  const changed = await invoke('s', request);
  assert(!changed.ok && changed.code === 'stale');
  success(await invoke('s', { op: 'status' }), 'status');
  const preview = success(await invoke('s', request), 'push-preview').preview;
  const push = { ...request, op: 'push', expectedVersion: preview.version } as const;
  assert.equal((await invoke('s', push)).ok, false);
  assert.deepEqual(prompts, []);
  const cancelled = await invoke('s', { ...push, allowHooks: true });
  assert(!cancelled.ok && cancelled.code === 'cancelled');
  assert.match(prompts[0], /pre-push/);
  assert.equal(existsSync(join(root, 'ran')), false);
  assert.equal(raw('--git-dir', remote, 'branch', '--list'), '');
});

test('pre-push hook rejection, active ref divergence and invalid flags stop completion', async t => {
  const { commit, raw, run, dir, hook, root } = repository(t);
  const base = commit();
  const remote = join(dir, 'bare.git');
  raw('init', '--quiet', '--bare', remote);
  raw('remote', 'add', 'origin', remote);
  const push = { op: 'push', remote: 'origin', branch: 'main' } as const;
  success(await run(push), 'push');
  commit('follow-up');
  hook('pre-push', 'echo stop-here >&2; exit 1');
  const denied = await run({ ...push, allowHooks: true });
  assert(!denied.ok && denied.message.includes('stop-here'));
  assert.equal(raw('--git-dir', remote, 'rev-parse', 'refs/heads/main'), base);
  rmSync(join(root, '.git/hooks/pre-push'));
  success(await run(push), 'push');
  raw('switch', '-qc', 'new-main', base);
  commit('different');
  raw('branch', '-M', 'main');
  const diverged = await run(push);
  assert(!diverged.ok && diverged.message.includes('分叉'));
  for (const request of [{ ...push, force: true }, { op: 'history', allowHooks: true }, { op: 'stage', paths: 'a' },
    { op: 'branch-create', switchTo: 'true', name: 'bad' }]) assert.equal((await run(request as WorkGitRequest)).ok, false);
});

test('custom project hooks require authorization, and server-side rejection is never reported as success', async t => {
  const { root, dir, raw, commit, status, run, write } = repository(t);
  commit();
  mkdirSync(join(root, '.hooks'));
  raw('config', 'core.hooksPath', '.hooks');
  writeFileSync(join(root, '.hooks', 'pre-commit'), '#!/bin/sh\necho reviewed-script >&2\n', { mode: 0o755 });
  write('a', 'reviewed\n');
  success(await run({ op: 'stage', paths: ['a'] }), 'stage');
  const snapshot = await status();
  assert.match(snapshot.hooks![0].script, /reviewed-script/);
  const receipt = success(await run({ op: 'commit', message: 'review', allowHooks: true, expectedVersion: snapshot.version }), 'commit');
  assert.match(receipt.output, /reviewed-script/);
  const remote = join(dir, 'bare.git');
  raw('init', '--quiet', '--bare', remote);
  raw('remote', 'add', 'origin', remote);
  writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho server-denied >&2\nexit 1\n', { mode: 0o755 });
  const result = await run({ op: 'push', remote: 'origin', branch: 'main' });
  assert(!result.ok && result.message.includes('server-denied'), JSON.stringify(result));
  assert.equal(raw('--git-dir', remote, 'branch', '--list'), '');
});

test('new directory cannot be reused after approval, and read scope rejects a nested project path', async t => {
  const { root, dir, commit, raw } = repository(t);
  commit();
  const target = join(dir, 'created-by-other');
  const invoke = desktopWorkGit({
    session: () => ({ id: 's', kind: 'chat', workspace: root, permission: 'ask' }) as Session,
    canChange: () => true,
    confirm: async () => { mkdirSync(target); return true; },
    execute: runWorkGit,
  });
  const snapshot = success(await invoke('s', { op: 'status' }), 'status').status;
  const result = await invoke('s', { op: 'worktree-add', newBranch: 'review', path: target, expectedVersion: snapshot.version });
  assert(!result.ok && result.message.includes('already exists'));
  assert.equal(raw('branch', '--list', 'review'), '');
  const nested = join(root, 'subdirectory');
  mkdirSync(nested);
  const read = await runWorkGit(nested, { op: 'status' });
  assert(!read.ok && read.code === 'not-repository');
});
