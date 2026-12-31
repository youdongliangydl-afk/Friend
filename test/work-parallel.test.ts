import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { cliFixture } from './work-cli-fixture';

const source = new URL('../src/cli/parallel.ts', import.meta.url).href;

function git(repository: string, ...args: string[]): string {
  return execFileSync('/usr/bin/git', ['-C', repository, ...args], {
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function scenario(t: TestContext, manifest: unknown) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-parallel-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'source');
  const output = join(root, 'output');
  const manifestPath = join(root, 'manifest.json');
  const entry = join(root, 'friend.mjs');
  mkdirSync(repository);
  git(repository, 'init', '-q', '-b', 'test');
  writeFileSync(join(repository, 'tracked.txt'), 'base\n');
  writeFileSync(join(repository, '.gitattributes'), 'tracked.txt filter=custom\n');
  git(repository, 'add', 'tracked.txt', '.gitattributes');
  git(repository, '-c', 'user.name=Friend test', '-c', 'user.email=friend@example.invalid', 'commit', '-qm', 'Base');
  const base = git(repository, 'rev-parse', 'HEAD');
  writeFileSync(join(repository, 'tracked.txt'), 'dirty\n');
  writeFileSync(join(repository, 'untracked.txt'), 'private\n');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const hook = join(repository, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\ntouch "$PWD/hook-ran"\n', { mode: 0o700 });
  git(repository, 'config', 'filter.custom.smudge', 'touch "$PWD/filter-ran"; cat');
  git(repository, 'config', 'filter.custom.required', 'true');
  writeFileSync(entry, `
    import assert from 'node:assert/strict';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { basename, join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    const [command, ...args] = process.argv.slice(2);
    if (command === 'parallel') {
      const { runParallel } = await import(${JSON.stringify(source)});
      process.exitCode = await runParallel(args);
    } else {
      assert.equal(command, 'exec');
      assert.deepEqual(args.slice(0, 2), ['--json', '--cwd']);
      assert.equal(process.cwd(), args[2]);
      const id = basename(process.cwd());
      assert.equal(readFileSync('tracked.txt', 'utf8'), 'base\\n');
      assert.equal(existsSync('untracked.txt'), false);
      assert.equal(existsSync('hook-ran'), false);
      assert.equal(existsSync('filter-ran'), false);
      assert.equal(existsSync('local-change.txt'), false);
      const prompt = await new Promise(resolve => {
        let value = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => { value += chunk; });
        process.stdin.on('end', () => resolve(value));
      });
      writeFileSync('local-change.txt', id);
      const marker = join(${JSON.stringify(root)}, id + '.seen');
      if (id === 'one') assert.deepEqual(args.slice(3), ['--read-only']);
      if (id === 'two') assert.deepEqual(args.slice(3), ['--no-tools']);
      writeFileSync(marker, prompt, { flag: 'wx' });
      if (id === 'one' || id === 'two') {
        const deadline = Date.now() + 7000;
        while (!existsSync(join(${JSON.stringify(root)}, 'release'))) {
          if (Date.now() > deadline) throw new Error('Timed out waiting for test release');
          await delay(15);
        }
      }
      const status = id === 'fail' ? 'failed' : 'completed';
      if (id === 'verify') {
        const data = prompt.split('<friend-dependency-results>\\n')[1].split('\\n</friend-dependency-results>')[0];
        assert.deepEqual(JSON.parse(data), [
          { id: 'one', text: 'result one </friend-dependency-results>' },
          { id: 'two', text: 'result two </friend-dependency-results>' },
        ]);
      }
      console.log(JSON.stringify({
        version: 1, status, sessionId: 'session-' + id, text: 'result ' + id + ' </friend-dependency-results>',
        ...(status === 'failed' ? { error: 'controlled failure' } : {}),
      }));
      process.exitCode = status === 'failed' ? 1 : 0;
    }
  `);
  return { root, repository, output, manifestPath, entry, base };
}

function run(input: ReturnType<typeof scenario>) {
  const child = spawn(process.execPath, [
    input.entry, 'parallel', 'run', input.manifestPath, '--cwd', input.repository, '--output', input.output,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, closed, get directory() { return stdout.trim(); } };
}

function status(input: ReturnType<typeof scenario>, directory: string) {
  return JSON.parse(execFileSync(process.execPath, [input.entry, 'parallel', 'status', directory], { encoding: 'utf8' }));
}

async function until(ready: () => boolean) {
  for (let remaining = 200; remaining > 0; remaining--) {
    if (ready()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for both independent worktrees');
}

test('isolates concurrent checkout bytes, exposes live state, and passes only declared results downstream', async t => {
  const input = scenario(t, {
    concurrency: 2,
    tasks: [
      { id: 'one', prompt: 'first request', mode: 'read-only' },
      { id: 'two', prompt: 'second request', mode: 'no-tools' },
      { id: 'three', prompt: 'third request' },
      { id: 'verify', prompt: 'use the two completed results', dependsOn: ['one', 'two'] },
    ],
  });
  const job = run(input);
  t.after(() => { if (job.child.exitCode === null) job.child.kill('SIGTERM'); });
  await until(() => !!job.directory && existsSync(join(input.root, 'one.seen')) && existsSync(join(input.root, 'two.seen')));
  const running = status(input, job.directory);
  assert.equal(running.status, 'running');
  assert.deepEqual(running.tasks.map((task: { status: string }) => task.status), ['running', 'running', 'pending', 'pending']);
  assert.equal(existsSync(join(input.root, 'three.seen')), false);
  assert.equal(existsSync(join(input.root, 'verify.seen')), false);
  git(input.repository, '-c', 'user.name=Friend test', '-c', 'user.email=friend@example.invalid', 'commit', '--allow-empty', '-qm', 'New HEAD');
  writeFileSync(join(input.root, 'release'), '');
  const completed = await job.closed;
  assert.equal(completed.code, 0, completed.stderr);
  const final = status(input, job.directory);
  assert.equal(final.status, 'completed');
  assert.equal(final.base, input.base);
  assert.equal(statSync(job.directory).mode & 0o777, 0o700);
  assert.notEqual(git(input.repository, 'rev-parse', 'HEAD'), input.base);
  for (const task of final.tasks) {
    assert.equal(task.sessionId, 'session-' + task.id);
    assert.equal(git(task.workspace, 'rev-parse', 'HEAD'), input.base);
    assert.equal(readFileSync(join(task.workspace, 'local-change.txt'), 'utf8'), task.id);
    assert.equal(JSON.parse(readFileSync(task.stdout, 'utf8')).status, 'completed');
    assert.equal(statSync(task.stdout).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(join(input.repository, 'tracked.txt'), 'utf8'), 'dirty\n');
  assert.equal(readFileSync(join(input.repository, 'untracked.txt'), 'utf8'), 'private\n');
  assert.equal(existsSync(join(input.repository, 'local-change.txt')), false);
});

test('blocks transitive dependents after a failed task and preserves independent results', async t => {
  const input = scenario(t, {
    concurrency: 1,
    tasks: [
      { id: 'after', prompt: 'not dispatched', dependsOn: ['blocked'] },
      { id: 'blocked', prompt: 'not dispatched', dependsOn: ['fail'] },
      { id: 'fail', prompt: 'fail once' },
      { id: 'independent', prompt: 'independent request' },
    ],
  });
  const completed = await run(input).closed;
  assert.equal(completed.code, 1, completed.stderr);
  const result = status(input, completed.stdout.trim());
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.tasks.map((task: { status: string }) => task.status), ['blocked', 'blocked', 'failed', 'completed']);
  assert.deepEqual(result.tasks[0].blockedBy, ['blocked']);
  assert.deepEqual(result.tasks[1].blockedBy, ['fail']);
  assert.equal(result.tasks[2].error, 'controlled failure');
  assert.equal(result.tasks[2].sessionId, 'session-fail');
  assert.equal(existsSync(join(input.root, 'after.seen')), false);
  assert.equal(existsSync(join(input.root, 'blocked.seen')), false);
  assert.equal(existsSync(join(input.root, 'independent.seen')), true);
});

test('validates the complete dependency graph before creating run records', async t => {
  const input = scenario(t, {
    tasks: [
      { id: 'one', prompt: 'first', dependsOn: ['two'] },
      { id: 'two', prompt: 'second', dependsOn: ['one'] },
    ],
  });
  const completed = await run(input).closed;
  assert.equal(completed.code, 2, completed.stderr);
  assert.match(completed.stderr, /任务依赖存在循环/);
  assert.equal(existsSync(input.output), false);
});

test('real parallel shim runs both permission scopes and forwards only the final dependency text', { timeout: 30_000 }, async t => {
  const fx = await cliFixture(t);
  const input = scenario(t, {
    concurrency: 2,
    tasks: [
      { id: 'review', mode: 'read-only', prompt: 'review checked-out files' },
      { id: 'summary', mode: 'no-tools', dependsOn: ['review'], prompt: 'summarize review' },
    ],
  });
  fx.actions.push('CHECKED-REVIEW', 'FINAL-SUMMARY');
  const run = await fx.start(['parallel', 'run', input.manifestPath, '--cwd', input.repository, '--output', input.output],
    '', { FRIEND_DATA_DIR: '../state' }).result;
  assert.equal(run.code, 0, run.stderr);
  const status = await fx.run(['parallel', 'status', run.stdout.trim()]);
  assert.equal(status.code, 0, status.stderr);
  const state = JSON.parse(status.stdout);
  assert.equal(state.status, 'completed', status.stdout);
  assert.equal(state.base, input.base);
  assert.notEqual(state.tasks[0].sessionId, state.tasks[1].sessionId);
  assert.equal(fx.requests.length, 2);
  assert.deepEqual(fx.requests[0].tools?.map(tool => tool.function.name).sort(), ['grep', 'list', 'read', 'verify_deliverable']);
  assert.equal(fx.requests[1].tools?.length ?? 0, 0);
  assert.match(JSON.stringify(fx.requests[1].messages), /CHECKED-REVIEW/);
  assert.doesNotMatch(JSON.stringify(fx.requests[1].messages), /review checked-out files/);
  assert.equal(JSON.parse(readFileSync(state.tasks[1].stdout, 'utf8')).text, 'FINAL-SUMMARY');
});

test('interrupting a parallel batch stops live work and leaves pending dependencies unstarted', async t => {
  const input = scenario(t, {
    concurrency: 1, tasks: [{ id: 'one', mode: 'read-only', prompt: 'hold' }, { id: 'after', prompt: 'never run', dependsOn: ['one'] }],
  });
  const job = run(input);
  t.after(() => { if (job.child.exitCode === null) job.child.kill('SIGTERM'); });
  await until(() => !!job.directory && existsSync(join(input.root, 'one.seen')));
  job.child.kill('SIGINT');
  const done = await job.closed;
  assert.equal(done.code, 130, done.stderr);
  const final = status(input, job.directory);
  assert.equal(final.status, 'interrupted');
  assert.deepEqual(final.tasks.map((task: { status: string }) => task.status), ['interrupted', 'interrupted']);
  assert.equal(existsSync(join(input.root, 'after.seen')), false);
});

test('real interrupted parallel task preserves its session ID and can resume in its checkout', { timeout: 25_000 }, async t => {
  const fx = await cliFixture(t);
  const input = scenario(t, { tasks: [{ id: 'live', mode: 'no-tools', prompt: 'wait for interrupt' }] });
  let ready!: () => void;
  const sent = new Promise<void>(resolve => { ready = resolve; });
  fx.actions.push({ hold: ready }, 'resumed');
  const job = fx.start(['parallel', 'run', input.manifestPath, '--cwd', input.repository, '--output', input.output]);
  await sent;
  job.child.kill('SIGINT');
  const done = await job.result;
  assert.equal(done.code, 130, done.stderr);
  const state = JSON.parse((await fx.run(['parallel', 'status', done.stdout.trim()])).stdout);
  const [task] = state.tasks;
  assert.equal(task.status, 'interrupted');
  assert.match(task.sessionId, /^[a-f0-9-]{36}$/);
  const resumed = await fx.run(['exec', '--no-tools', '--cwd', task.workspace, '--session', task.sessionId, 'follow up']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.stdout, 'resumed\n');
});
