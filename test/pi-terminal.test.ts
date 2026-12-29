import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PiTerminals } from '../src/pi/terminal';

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for actual terminal execution');
    await delay(25);
  }
}

function isAlive(pid: number): boolean {
  try {
    return !execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' })
      .trim()
      .startsWith('Z');
  } catch {
    return false;
  }
}

test('PTYs execute in their own workspaces, never inherit app credentials and close their processes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'friend-pi-terminal-'));
  const workspaces = new Map([
    ['alpha', join(root, 'a')],
    ['beta', join(root, 'b')],
  ]);
  for (const cwd of workspaces.values()) mkdirSync(cwd);
  const events: { id: string; kind: 'data' | 'exit'; data: string }[] = [];
  const terminals = new PiTerminals(
    (id) => {
      const workspace = workspaces.get(id);
      if (!workspace) throw new Error('Unapproved session');
      return workspace;
    },
    (id, kind, data) => events.push({ id, kind, data }),
  );
  const privateNames = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ARK_API_KEY',
    'FRIEND_MODEL_KEY',
    'FRIEND_PI_HOME',
    'PRIVATE_RUNTIME_SECRET',
    'BASH_ENV',
    'ZDOTDIR',
  ];
  const original = [...privateNames, 'HOME'].map((name) => [name, process.env[name]] as const);
  for (const name of privateNames) process.env[name] = 'canary-terminal-private-data';
  const shellHome = join(root, 'home');
  mkdirSync(shellHome);
  writeFileSync(join(shellHome, '.zshenv'), 'export UNEXPECTED_SHELL_SECRET=canary-terminal-private-data\n');
  writeFileSync(join(shellHome, '.zshrc'), 'export UNEXPECTED_SHELL_SECRET=canary-terminal-private-data\n');
  process.env.HOME = shellHome;
  t.after(async () => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      await terminals.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  assert.throws(() => terminals.start('assistant', 80, 24), /Unapproved session/);
  assert.throws(() => terminals.start('alpha', 0, 24), /终端尺寸无效/);
  terminals.start('alpha', 80, 24);
  assert.throws(() => terminals.start('alpha', 80, 24), /已有终端/);
  terminals.start('beta', 91, 27);
  const alpha = workspaces.get('alpha')!;
  const beta = workspaces.get('beta')!;
  terminals.write(
    'alpha',
    'pwd -P > cwd; env > env.txt; printf "alpha-%s\\n" visible; echo $$ > shell.pid; touch alpha-done\r',
  );
  terminals.write(
    'beta',
    'pwd -P > cwd; printf "beta-%s\\n" visible; echo $$ > shell.pid; sleep 300 & echo $! > child.pid; touch beta-done\r',
  );
  await until(() => existsSync(join(alpha, 'alpha-done')) && existsSync(join(beta, 'beta-done')));
  assert.equal(readFileSync(join(alpha, 'cwd'), 'utf8').trim(), realpathSync.native(alpha));
  assert.equal(readFileSync(join(beta, 'cwd'), 'utf8').trim(), realpathSync.native(beta));
  assert.equal(existsSync(join(alpha, 'beta-done')), false);
  assert.equal(existsSync(join(beta, 'alpha-done')), false);
  const environment = readFileSync(join(alpha, 'env.txt'), 'utf8');
  assert.doesNotMatch(environment, /canary-terminal-private-data/);
  for (const name of privateNames)
    assert.equal(
      environment.split('\n').some((line) => line.startsWith(name + '=')),
      false,
      name,
    );
  const output = (id: string) =>
    events
      .filter((event) => event.id === id && event.kind === 'data')
      .map((event) => event.data)
      .join('');
  await until(() => output('alpha').includes('alpha-visible') && output('beta').includes('beta-visible'));
  assert.doesNotMatch(output('alpha'), /beta-visible/);
  assert.doesNotMatch(output('beta'), /alpha-visible/);

  terminals.resize('alpha', 99, 31);
  terminals.write('alpha', 'stty size > size; touch resize-done; exit 7\r');
  await until(
    () =>
      existsSync(join(alpha, 'resize-done')) &&
      events.some((event) => event.id === 'alpha' && event.kind === 'exit'),
  );
  assert.equal(readFileSync(join(alpha, 'size'), 'utf8').trim(), '31 99');
  assert.equal(events.find((event) => event.id === 'alpha' && event.kind === 'exit')?.data, '7');
  assert.equal(isAlive(Number(readFileSync(join(alpha, 'shell.pid'), 'utf8'))), false);
  assert.throws(() => terminals.write('alpha', 'pwd'), /终端已关闭/);

  const shell = Number(readFileSync(join(beta, 'shell.pid'), 'utf8'));
  const child = Number(readFileSync(join(beta, 'child.pid'), 'utf8'));
  assert.ok(isAlive(shell) && isAlive(child));
  await terminals.close('beta');
  assert.equal(isAlive(shell), false);
  assert.equal(isAlive(child), false);
  assert.ok(events.some((event) => event.id === 'beta' && event.kind === 'exit'));
  // Reopening the same session creates a fresh real shell after the close has finished.
  terminals.start('beta', 80, 24);
  terminals.write('beta', 'echo $$ > reopened.pid\r');
  await until(() => existsSync(join(beta, 'reopened.pid')));
  const reopened = Number(readFileSync(join(beta, 'reopened.pid'), 'utf8'));
  assert.notEqual(reopened, shell);
  await terminals.dispose();
  assert.equal(isAlive(reopened), false);
  assert.throws(() => terminals.start('alpha', 80, 24), /终端服务已关闭/);
});

test('only a busy authorized interactive PTY appears in the cross-session overview', async t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-pty-status-'));
  const workspace = realpathSync.native(root);
  let changed = 0;
  const pty = new PiTerminals(() => workspace, () => {}, () => changed++);
  t.after(async () => {
    await pty.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const session = { id: 'q', workspace, kind: 'chat', title: '工作会话' } as import('../src/pi/shared').Session;
  pty.start(session.id, 80, 24);
  assert.deepEqual(pty.tasks([session]), []);
  pty.write(session.id, 'sleep 3 && echo hidden-argument\r');
  await until(() => pty.tasks([session]).length === 1);
  assert.equal(pty.tasks([session])[0].interactive, true);
  assert.doesNotMatch(JSON.stringify(pty.tasks([session])), /hidden-argument|sleep/);
  assert.deepEqual(pty.tasks([]), []);
  assert.deepEqual(pty.tasks([{ ...session, archived: true }]), []);
  assert.deepEqual(pty.tasks([{ ...session, workspace: workspace + '-moved' }]), []);
  await until(() => pty.tasks([session]).length === 0);
  assert.ok(changed >= 2);
  assert.equal(pty.hasSession(session.id), true);
});
