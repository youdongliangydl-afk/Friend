import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceFiles } from '../src/tools/files';
import { ProjectTestRunner } from '../src/tools/project-test';

const call = { id: 'check', name: 'run_tests' } as const;
const signal = () => new AbortController().signal;

function fixture(t: TestContext, timeoutMs?: number) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-run-tests-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'sample project');
  mkdirSync(root);
  const manifest = join(root, 'package.json');
  const groups: (number | null)[] = [];
  const runner = new ProjectTestRunner(new WorkspaceFiles(root), timeoutMs, pid => groups.push(pid));
  const install = (script: string) => writeFileSync(manifest, JSON.stringify({ scripts: { test: script } }));
  return { temp, root, manifest, runner, install, groups };
}

function assertGroupCleared(groups: (number | null)[]) {
  const [pid] = groups;
  assert.ok(pid && pid > 1);
  assert.deepEqual(groups, [pid, null]);
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
}

test('only the reviewed root test script runs with project binaries, no hooks or inherited secrets', async t => {
  const { root, manifest, runner } = fixture(t);
  process.env.FRIEND_TEST_SECRET_CANARY = 'private';
  t.after(() => { delete process.env.FRIEND_TEST_SECRET_CANARY; });
  const bin = join(root, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'check-project'), '#!/bin/sh\nnode check.cjs\n', { mode: 0o755 });
  writeFileSync(join(root, 'check.cjs'), `
    if (process.env.FRIEND_TEST_SECRET_CANARY || process.env.ELECTRON_RUN_AS_NODE) process.exit(2);
    process.stdout.write(process.cwd());
    process.stderr.write("diagnostic");
  `);
  writeFileSync(manifest, JSON.stringify({ scripts: { pretest: 'touch pre', test: 'check-project', posttest: 'touch post' } }));
  writeFileSync(join(root, '.npmrc'), 'script-shell=/does/not/exist\n');
  const proposal = runner.propose(call);
  assert.equal(proposal.script, 'check-project');
  const result = await runner.execute(JSON.parse(JSON.stringify(proposal)), signal());
  assert.equal(result.status, 'passed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.truncated, false);
  assert.ok(result.output.includes(root) && result.output.includes('diagnostic'));
  assert.ok(!existsSync(join(root, 'pre')) && !existsSync(join(root, 'post')));
});

test('missing, malformed, linked or empty scripts and model-supplied parameters are rejected', t => {
  const { temp, root, manifest, runner, install } = fixture(t);
  writeFileSync(join(temp, 'package.json'), '{"scripts":{"test":"exit 0"}}');
  assert.throws(() => runner.propose(call));
  for (const invalid of ['{', '{}', '{"scripts":{"test":true}}', '{"scripts":{"test":" "}}']) {
    writeFileSync(manifest, invalid);
    assert.throws(() => runner.propose(call));
  }
  install('exit 0');
  const withArgs = { ...call, command: 'exit 1' };
  assert.throws(() => runner.propose(withArgs));
  const real = join(root, 'real.json');
  renameSync(manifest, real);
  symlinkSync(real, manifest);
  assert.throws(() => runner.propose(call));
  renameSync(manifest, join(root, 'linked.json'));
  linkSync(real, manifest);
  assert.throws(() => runner.propose(call));
});

test('manifest changes, substituted scripts and a replaced workspace invalidate approval before launch', async t => {
  const { root, temp, runner, install } = fixture(t);
  const script = 'touch started';
  install(script);
  const approved = runner.propose(call);
  assert.equal((await runner.execute({ ...approved, script: 'touch started; exit 1' }, signal())).status, 'not_started');
  install('touch started; exit 2');
  assert.equal((await runner.execute(approved, signal())).status, 'not_started');
  assert.ok(!existsSync(join(root, 'started')));
  renameSync(root, join(temp, 'saved'));
  mkdirSync(root);
  install(script);
  assert.equal((await runner.execute(approved, signal())).status, 'not_started');
  assert.ok(!existsSync(join(root, 'started')));
});

test('the full script must fit the approval and contain no hidden control or bidirectional characters', t => {
  const { runner, install } = fixture(t);
  for (const text of ['测'.repeat(342), '\u202E', '\u2066', '\r', '\u0000', '\u200B', '\uD800', '\u001B[2J']) {
    install('echo ' + text);
    assert.throws(() => runner.snapshot(), /无法完整展示/);
  }
  const script = 'echo first\n\techo second';
  install(script);
  assert.equal(runner.snapshot().script, script);
  assert.deepEqual(runner.propose(call), { ...runner.snapshot(), call });
});

test('large multi-byte output is bounded across both pipes while the script finishes with its real exit code', async t => {
  const { root, runner, install } = fixture(t);
  install('node noisy.cjs');
  writeFileSync(join(root, 'noisy.cjs'), `
    process.stdout.write("测".repeat(500000));
    process.stderr.write("试".repeat(500000));
    process.exitCode = 17;
  `);
  const result = await runner.execute(runner.propose(call), signal());
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 17);
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(result.output), 8190);
  assert.doesNotMatch(result.output, /\uFFFD/);
});

test('a timeout stops the running test and records the signal', { timeout: 5000 }, async t => {
  const { runner, install, groups } = fixture(t, 150);
  install('sleep 30');
  const result = await runner.execute(runner.propose(call), signal());
  assert.equal(result.status, 'timed_out');
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.exitCode, null);
  assertGroupCleared(groups);
});

test('cancellation before dispatch never starts the script and mid-run cancellation kills descendants', { timeout: 5000 }, async t => {
  const { root, runner, install, groups } = fixture(t, 3000);
  install('(touch started; sleep 0.5; touch leaked) & wait');
  const proposal = runner.propose(call);
  assert.equal((await runner.execute(proposal, AbortSignal.abort())).status, 'cancelled');
  assert.deepEqual(groups, []);
  const started = join(root, 'started');
  assert.ok(!existsSync(started));
  const controller = new AbortController();
  const pending = runner.execute(proposal, controller.signal);
  for (let n = 0; n < 100 && !existsSync(started); n++) await delay(10);
  controller.abort();
  assert.ok(existsSync(started));
  assert.equal((await pending).status, 'cancelled');
  assertGroupCleared(groups);
  await delay(600);
  assert.ok(!existsSync(join(root, 'leaked')));
});

test('normal shell completion still cleans up inherited background jobs', { timeout: 5000 }, async t => {
  const { root, runner, install, groups } = fixture(t, 3000);
  install('(sleep 0.5; touch leaked) & exit 7');
  const result = await runner.execute(runner.propose(call), signal());
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 7);
  assertGroupCleared(groups);
  await delay(600);
  assert.ok(!existsSync(join(root, 'leaked')));
});

test('unconfirmed group termination stays unknown even if the direct child can be stopped', { timeout: 5000 }, async t => {
  const { root, runner, install, groups } = fixture(t, 3000);
  install('touch started; exec sleep 3');
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, sig?: number | NodeJS.Signals) => {
    if (groups[0] && pid === -groups[0] && sig === 'SIGKILL') {
      throw Object.assign(new Error('Group signal denied'), { code: 'EPERM' });
    }
    return kill(pid, sig);
  });
  const controller = new AbortController();
  const pending = runner.execute(runner.propose(call), controller.signal);
  const marker = join(root, 'started');
  for (let n = 0; n < 100 && !existsSync(marker); n++) await delay(10);
  controller.abort();
  const result = await pending;
  assert.ok(existsSync(marker));
  assert.equal(result.status, 'unknown');
  assert.equal(result.signal, 'SIGKILL');
  assertGroupCleared(groups);
});

for (const persistent of [false, true]) {
  test(`group cleanup ${persistent ? 'stays unknown without confirmation' : 'confirms cancellation after transient EPERM'}`, { timeout: 5000 }, async t => {
    const { root, install, runner, groups: tracked } = fixture(t, 3000);
    install('touch started; exec sleep 30');
    const controller = new AbortController();
    const kill = process.kill.bind(process);
    let delivered = false, denied = 0, confirmed = false;
    const sent: (number | NodeJS.Signals | undefined)[] = [];
    // Deliver the actual cancellation. Only the follow-up cleanup of this specific group is faulted.
    t.mock.method(process, 'kill', (pid: number, sig?: number | NodeJS.Signals) => {
      if (!tracked[0] || pid !== -tracked[0]) return kill(pid, sig);
      sent.push(sig);
      if (!delivered && sig === 'SIGKILL') {
        delivered = kill(pid, sig);
        return delivered;
      }
      if (delivered && (persistent || !denied)) {
        denied++;
        throw Object.assign(new Error('Group cleanup denied'), { code: 'EPERM' });
      }
      try { return kill(pid, sig); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') confirmed = true;
        throw error;
      }
    });
    const pending = runner.execute(runner.propose(call), controller.signal);
    const marker = join(root, 'started');
    for (let n = 0; n < 100 && !existsSync(marker); n++) await delay(10);
    controller.abort();
    const result = await pending;
    assert.ok(existsSync(marker) && delivered && denied > 0);
    assert.equal(result.status, persistent ? 'unknown' : 'cancelled');
    assert.deepEqual(sent.slice(0, 3), ['SIGSTOP', 'SIGKILL', 0]);
    assert.equal(confirmed, !persistent);
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, 'SIGKILL');
    assert.deepEqual(tracked, [tracked[0], null]);
    assert.throws(() => kill(-tracked[0]!, 0), { code: 'ESRCH' });
  });
}
