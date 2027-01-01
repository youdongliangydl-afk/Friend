import { effectSpec } from '../src/pi/tool-effect-contract';
import { builtinMode } from '../src/pi/mode-types';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';

interface Observation {
  event: 'boot' | 'init' | 'send' | 'answer';
  pid: number;
  workspace: string;
  dataDir: string;
  preload?: boolean;
  inheritedSecret?: boolean;
  model?: string;
  id?: string;
  value?: boolean;
}

function assertExited(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

/** A real subprocess with observable IPC and no provider, tool or network access. */
function fixture(t: TestContext, legacy = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-cold-host-')));
  const log = join(root, 'observations.jsonl');
  const worker = join(root, 'worker.mjs');
  writeFileSync(log, '');
  writeFileSync(
    worker,
    String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
const record = (event, fields = {}) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  event, pid: process.pid, workspace: process.cwd(), dataDir: process.env.PI_CODING_AGENT_DIR, ...fields,
}) + '\n');
record('boot', {
  preload: process.argv[2] === '--friend-pi-preload',
  inheritedSecret: process.env.FRIEND_PRELOAD_TEST_SECRET !== undefined,
});
process.on('disconnect', () => process.exit(0));
process.on('message', (cmd) => {
  if (cmd.type === 'init') {
    record('init', { id: cmd.id, model: cmd.config.model });
    const piSessionId = cmd.piSessionId ?? randomUUID();
    const file = cmd.file ?? join(cmd.dataDir, 'fixture_' + piSessionId + '.jsonl');
    if (!cmd.file) writeFileSync(file, JSON.stringify({ type: 'session', id: piSessionId, cwd: cmd.workspace }) + '\n');
    process.send({ type: 'ready', inputReceipts: true, effectReceipts: ${!legacy}, file, piSessionId, messages: [], tools: ['write'] });
  } else if (cmd.type === 'send') {
    record('send', { id: cmd.id });
    process.send({ type: 'started' });
    process.send({ type: 'ack', id: cmd.id, inputRevision: cmd.inputRevision, inputOperation: cmd.inputOperation, entryId: randomUUID(), status: 'consumed' });
    if (cmd.text === 'approval') {
      process.send({ type: 'toolEffect', id: 'reserve', revision: cmd.revision,
        command: { phase: 'reserve', ...${JSON.stringify(effectSpec("write","stub-call",{ path:"stub.txt", content:"example" }))} } });
      process.send({ type: 'request', request: { kind: 'approval', id: 'approve', callId: 'stub-call', tool: 'write',
        risk: 'write', title: 'fixture', detail: '', revision: cmd.revision } });
    } else if (cmd.text !== 'hold') process.send({ type: 'settled', aborted: false });
  } else if (cmd.type === 'answer') {
    if (cmd.id === 'reserve') {
      if (cmd.value?.kind !== 'reserved') process.exit(3);
      return;
    }
    record('answer', { id: cmd.id, value: cmd.value });
    process.send({ type: 'settled', aborted: false });
  } else if (cmd.type === 'abort') process.send({ type: 'settled', aborted: true });
  else if (cmd.type === 'close') process.exit(0);
});
`,
  );

  const profiles = ['first', 'second'].map((id) => ({
    id,
    model: 'fixture-' + id,
    baseUrl: 'http://127.0.0.1:1/v1',
    active: id === 'first',
    locked: false,
  }));
  const settings: Settings = {
    profiles,
    defaultMode: 'steer',
    permission: 'ask',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  const reads = { model: 0, web: 0, resources: 0 };
  const host = new PiHost(
    root,
    worker,
    {
      get: () => settings,
      model(id) {
        reads.model++;
        return { ...profiles.find((p) => p.id === id)!, apiKey: 'fixture-only' };
      },
      web() {
        reads.web++;
        return { provider: 'duckduckgo' };
      },
      resources() {
        reads.resources++;
        return {};
      },
    },
    () => {},
  );
  const events = new EventEmitter();
  host.extension.event = (s, type) => events.emit(`${type}:${s.id}`);
  const originalSecret = process.env.FRIEND_PRELOAD_TEST_SECRET;
  process.env.FRIEND_PRELOAD_TEST_SECRET = 'sentinel';
  t.after(async () => {
    if (originalSecret === undefined) delete process.env.FRIEND_PRELOAD_TEST_SECRET;
    else process.env.FRIEND_PRELOAD_TEST_SECRET = originalSecret;
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });

  function observations(): Observation[] {
    return readFileSync(log, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  }
  function observe(match: (entry: Observation) => boolean) {
    return new Promise<Observation>((resolve, reject) => {
      const signal = AbortSignal.timeout(5000);
      const watcher = watch(log, check);
      function close() {
        watcher.close();
        signal.removeEventListener('abort', failed);
      }
      function failed() {
        close();
        reject(Error('worker observation was not received'));
      }
      function check() {
        const found = observations().find(match);
        if (found) {
          close();
          resolve(found);
        }
      }
      signal.addEventListener('abort', failed, { once: true });
      check();
    });
  }
  const event = (id: string, type: string) =>
    once(events, `${type}:${id}`, { signal: AbortSignal.timeout(5000) });
  const boot = (workspace: string) => observe((e) => e.event === 'boot' && e.workspace === workspace);
  return { host, reads, observations, observe, event, boot };
}

async function waitFor<T>(check: () => T | undefined, message: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitExited(pid: number) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw Error(`worker ${pid} did not exit`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function preloadedWorker(host: PiHost) {
  return (host as unknown as { preloaded?: { id: string; child: ChildProcess } }).preloaded;
}

async function completeTurn(f: ReturnType<typeof fixture>, s: { id: string }, text: string) {
  const settled = f.event(s.id, 'settled');
  f.host.send({ type: 'send', id: s.id, text });
  await settled;
  const stored = f.host.catalog.get(s.id);
  const file = stored.file;
  assert.ok(file, 'expected the fixture to persist a real session file');
  assert.equal(existsSync(file), true);
  await f.host.release(s.id);
  return stored;
}

async function fileSession(
  f: ReturnType<typeof fixture>,
  options: Parameters<PiHost['create']>[0] = {},
  text = 'fixture turn',
) {
  return completeTurn(f, f.host.create(options), text);
}

test('stopping before Pi is ready restores the correct queue and never fabricates a transcript', async (t) => {
  const { host, observations } = fixture(t);
  const s = host.create();
  const first = host.send({ type: 'send', id: s.id, text: '整理读书会的议题' });
  const second = host.send({ type: 'send', id: s.id, text: '下一轮再检查遗漏', mode: 'followUp' });
  const view = host.view(s.id);
  assert.equal(view.session.status, 'starting');
  assert.equal(view.submission?.id, first);
  assert.equal(view.submission?.recorded, false);
  assert.deepEqual(
    view.queue.map((row) => row.id),
    [first, second],
  );
  assert.deepEqual(view.messages, []);
  host.stop(s.id);
  const stopped = host.view(s.id);
  assert.equal(stopped.session.status, 'interrupted');
  assert.equal(stopped.submission, undefined);
  assert.deepEqual(stopped.messages, []);
  assert.deepEqual(
    stopped.queue.map((row) => row.status),
    ['uncertain', 'uncertain'],
  );
  host.dequeue(s.id, first);
  assert.deepEqual(
    host.view(s.id).queue.map((row) => row.id),
    [second],
  );
  await host.release(s.id);
  assert.equal(
    observations().some((e) => e.event === 'send'),
    false,
  );
});

test('ordinary session preloads a process and admits only the latest model and permissions on send', async (t) => {
  const { host, reads, observations, observe, event, boot } = fixture(t);
  const s = host.create();
  const before = await boot(s.workspace);
  assert.equal(before.preload, true);
  assert.equal(before.inheritedSecret, false);
  assert.equal(before.dataDir, host.catalog.dir(s.id));
  assert.deepEqual(reads, { model: 0, web: 0, resources: 0 });
  assert.deepEqual(
    observations().map((e) => e.event),
    ['boot'],
  );
  assert.equal(existsSync(before.dataDir), false);
  assert.equal(host.pluginBusy(s.id), false);
  assert.equal(host.view(s.id).session.status, 'idle');

  await host.update(s.id, { profileId: 'second' });
  host.update(s.id, { permission: 'auto' });
  assert.equal(reads.model, 1);
  const settled = event(s.id, 'settled');
  const id = host.send({ type: 'send', id: s.id, text: 'approval' });
  const initialized = await observe((e) => e.event === 'init' && e.id === s.id);
  assert.equal(initialized.pid, before.pid);
  assert.equal(initialized.model, 'fixture-second');
  assert.equal(initialized.dataDir, before.dataDir);
  assert.equal((await observe((e) => e.event === 'send' && e.id === id)).pid, before.pid);
  assert.equal((await observe((e) => e.event === 'answer')).value, true);
  await settled;
  assert.deepEqual(reads, { model: 2, web: 1, resources: 1 });
  assert.equal(host.catalog.queue(s.id).length, 0);
  assert.equal(observations().filter((e) => e.event === 'boot').length, 1);
  await host.release(s.id);
  assertExited(before.pid);
});

test('replaces only the speculative process and does not reuse a replaced workspace directory', async (t) => {
  const { host, boot, observe, event } = fixture(t);
  const first = host.create();
  const old = await boot(first.workspace);
  const selected = host.create();
  const staged = await boot(selected.workspace);
  assertExited(old.pid);
  assert.equal(staged.preload, true);
  assert.equal(existsSync(old.dataDir), false);

  renameSync(selected.workspace, selected.workspace + '-old');
  mkdirSync(selected.workspace);
  const settled = event(selected.id, 'settled');
  host.send({ type: 'send', id: selected.id, text: 'ordinary send' });
  const initialized = await observe((e) => e.event === 'init' && e.id === selected.id);
  assert.notEqual(initialized.pid, staged.pid);
  assert.equal(initialized.workspace, selected.workspace);
  await settled;
  await host.release(selected.id);
  assertExited(staged.pid);
  assertExited(initialized.pid);
});

test('pending warm process is released on real background work, expiration and close', async (t) => {
  const { host, boot, observe, event } = fixture(t);
  const unused = host.create();
  const warm = await boot(unused.workspace);
  const task = host.create({ kind: 'task' });
  const started = event(task.id, 'started');
  host.send({ type: 'send', id: task.id, text: 'hold' });
  const background = await observe((e) => e.event === 'init' && e.id === task.id);
  await started;
  await host.release(unused.id);
  assertExited(warm.pid);
  assert.notEqual(background.pid, warm.pid);
  // Even if a new chat is created during active background work, it must not launch a speculative worker.
  const during = host.create();
  const warmProcess = () => (host as unknown as { preloaded?: { child: ChildProcess } }).preloaded?.child;
  assert.equal(warmProcess(), undefined);
  assert.equal(existsSync(host.catalog.dir(during.id)), false);
  const stopped = event(task.id, 'settled');
  host.stop(task.id);
  await stopped;
  await host.release(task.id);
  assertExited(background.pid);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = host.create();
  const child = warmProcess();
  assert.ok(child?.pid);
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  t.mock.timers.tick(30_000);
  await exited;
  t.mock.timers.reset();
  assertExited(child.pid);
  assert.equal(host.pluginBusy(idle.id), false);
  assert.equal(existsSync(host.catalog.dir(idle.id)), false);

  const last = host.create();
  const lastBoot = await boot(last.workspace);
  await host.close();
  assertExited(lastBoot.pid);
  assert.equal(existsSync(lastBoot.dataDir), false);
});

test('actual Pi preload accepts only its own workspace and opens no history until init', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-cold-worker-')));
  const workspace = join(root, 'workspace');
  const other = join(root, 'other');
  const dataDir = join(root, 'session');
  const home = join(root, 'home');
  for (const dir of [workspace, other, home]) mkdirSync(dir);
  mkdirSync(join(workspace, '.pi', 'extensions'), { recursive: true });
  writeFileSync(join(workspace, '.pi', 'extensions', 'unexpected.js'), 'throw Error("project code loaded")');
  const children = new Set<ChildProcess>();
  t.after(async () => {
    await Promise.all(
      [...children].map(async (child) => {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }),
    );
    rmSync(root, { recursive: true, force: true });
  });

  function start() {
    const child = fork(
      fileURLToPath(new URL('../src/pi/worker.ts', import.meta.url)),
      ['--friend-pi-preload'],
      {
        cwd: workspace,
        execArgv: ['--import', import.meta.resolve('tsx')],
        env: {
          HOME: home,
          PATH: process.env.PATH,
          PI_OFFLINE: '1',
          PI_CODING_AGENT_DIR: dataDir,
          PI_CODING_AGENT_SESSION_DIR: dataDir,
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  }
  const init: Extract<ToWorker, { type: 'init' }> = {
    type: 'init',
    id: 'fixture',
    kind: 'chat',
    workspace,
    dataDir,
    config: { model: 'fixture-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test-only' },
    web: { provider: 'duckduckgo' },
    agentMode: builtinMode('ptc'),
  };
  const wrong = start();
  const failure = once(wrong, 'message', { signal: AbortSignal.timeout(5000) });
  const wrongExited = once(wrong, 'exit', { signal: AbortSignal.timeout(5000) });
  wrong.send({ ...init, workspace: other });
  assert.equal((await failure)[0].type, 'fatal');
  await wrongExited;
  assert.equal(existsSync(dataDir), false);

  const owned = start();
  const event = once(owned, 'message', { signal: AbortSignal.timeout(5000) });
  assert.equal(existsSync(dataDir), false);
  owned.send(init);
  const [ready] = (await event) as [FromWorker];
  assert.equal(ready.type, 'ready');
  if (ready.type === 'ready') {
    assert.ok(ready.tools.includes('read') && ready.tools.includes('codemode'));
    assert.equal(JSON.parse(readFileSync(ready.file, 'utf8').split('\n')[0]).cwd, workspace);
  }
  const closed = once(owned, 'exit', { signal: AbortSignal.timeout(5000) });
  owned.send({ type: 'close' });
  assert.deepEqual(await closed, [0, null]);
  assert.equal(existsSync(join(home, '.pi')), false);
});

test('a turn whose queue row cannot be stored never starts and can be sent again', async (t) => {
  const { host, observations, event } = fixture(t);
  const s = host.create();
  const title = host.view(s.id).session.title;
  const db = host.catalog.db;
  db.exec(
    "CREATE TEMP TRIGGER pi_cold_start_reject_commands BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'fixture rejects commands'); END",
  );
  try {
    assert.throws(() => host.send({ type: 'send', id: s.id, text: '第一次入库失败的消息' }));
    const failed = host.view(s.id);
    assert.equal(failed.session.status, 'idle');
    assert.equal(failed.session.title, title);
    assert.equal(failed.session.error, undefined);
    assert.deepEqual(failed.queue, []);
    assert.deepEqual(failed.messages, []);
    assert.equal(
      observations().some((e) => e.event === 'send'),
      false,
    );
  } finally {
    db.exec('DROP TRIGGER pi_cold_start_reject_commands');
  }
  // The speculative worker opened for the failed turn is released, so resending must wait for it.
  const deadline = Date.now() + 5000;
  while (host.pluginBusy(s.id)) {
    assert.ok(Date.now() < deadline, 'the released runner never finished exiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const settled = event(s.id, 'settled');
  const id = host.send({ type: 'send', id: s.id, text: '第二次发送应当成功' });
  await settled;
  const view = host.view(s.id);
  assert.equal(view.session.status, 'idle');
  assert.equal(view.queue.length, 0);
  assert.equal(
    observations().some((e) => e.event === 'send' && e.id === id),
    true,
  );
  await host.release(s.id);
});

test('prepareSession rejects invalid, archived, locked, managed task, parent/child and active sessions', async (t) => {
  const f = fixture(t);
  const { host, observations, event } = f;
  const boots = () => observations().filter((e) => e.event === 'boot').length;

  const invalid = '00000000-0000-0000-0000-000000000000';
  const invalidBoots = boots();
  assert.equal(host.prepareSession(invalid), false);
  assert.equal(host.prepareSession('not-a-session'), false);
  assert.equal(boots(), invalidBoots);
  assert.equal(existsSync(host.catalog.dir(invalid)), false);

  // A chat without a real session file has nothing to resume and must not get a session directory.
  const fresh = host.create();
  await host.release(fresh.id);
  const freshBoots = boots();
  assert.equal(host.prepareSession(fresh.id), false);
  assert.equal(boots(), freshBoots);
  assert.equal(existsSync(host.catalog.dir(fresh.id)), false);

  const base = await fileSession(f);
  const settings = host.config.get();
  const profile = settings.profiles.find((p) => p.id === 'first')!;
  profile.locked = true;
  const lockedBoots = boots();
  try {
    assert.equal(host.prepareSession(base.id), false);
  } finally {
    profile.locked = false;
  }
  assert.equal(boots(), lockedBoots);

  // A managed task is still an ordinary task: the extension marking it managed must not admit it.
  const task = host.create({ kind: 'task', taskId: 'fixture-task' });
  host.extension.managed = (s) => s.id === task.id;
  assert.equal(host.view(task.id).session.managed, true);
  assert.equal(host.view(task.id).session.permission, 'ask');
  await completeTurn(f, task, 'task fixture turn');
  const taskBoots = boots();
  assert.equal(host.prepareSession(task.id), false);
  assert.equal(boots(), taskBoots);

  const child = host.create({ parentId: base.id, workspace: base.workspace, profileId: 'first' });
  await completeTurn(f, child, 'child fixture turn');
  const childBoots = boots();
  assert.equal(host.prepareSession(child.id), false);
  assert.equal(boots(), childBoots);

  const childTask = host.create({ kind: 'task', taskId: 'fixture-child-task', parentId: base.id });
  await completeTurn(f, childTask, 'child task fixture turn');
  const childTaskBoots = boots();
  assert.equal(host.prepareSession(childTask.id), false);
  assert.equal(boots(), childTaskBoots);

  const active = host.create();
  const started = event(active.id, 'started');
  host.send({ type: 'send', id: active.id, text: 'hold' });
  await started;
  assert.equal(host.pluginBusy(active.id), true);
  const activeBoots = boots();
  assert.equal(host.prepareSession(active.id), false);
  assert.equal(boots(), activeBoots);
  const stopped = event(active.id, 'settled');
  host.stop(active.id);
  await stopped;
  await host.release(active.id);

  host.update(base.id, { archived: true });
  const archivedBoots = boots();
  assert.equal(host.prepareSession(base.id), false);
  assert.equal(boots(), archivedBoots);
});

test('prepareSession warms a resumable chat once without init or model access and send consumes the same worker', async (t) => {
  const f = fixture(t);
  const { host, reads, observations, event } = f;
  const s = await fileSession(f);
  const dataDir = host.catalog.dir(s.id);
  const sessionsDir = join(host.root, 'pi-sessions');
  const dataEntries = readdirSync(dataDir).sort();
  const sessionDirs = readdirSync(sessionsDir).sort();
  const boots = () => observations().filter((e) => e.event === 'boot');
  const bootsBefore = boots().length;
  const initsBefore = observations().filter((e) => e.event === 'init' && e.id === s.id).length;
  const sendsBefore = observations().filter((e) => e.event === 'send' && e.id === s.id).length;
  const readsBefore = { ...reads };

  host.prepareSession(s.id);
  host.prepareSession(s.id);
  const warm = await waitFor(() => {
    const list = boots();
    return list.length > bootsBefore ? list[list.length - 1] : undefined;
  }, 'prepared worker boot was not observed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(boots().length, bootsBefore + 1);
  assert.equal(warm.preload, true);
  assert.equal(warm.workspace, s.workspace);
  assert.equal(warm.dataDir, dataDir);
  assert.equal(preloadedWorker(host)?.id, s.id);
  assert.equal(preloadedWorker(host)?.child.pid, warm.pid);
  assert.equal(observations().filter((e) => e.event === 'init' && e.id === s.id).length, initsBefore);
  assert.equal(observations().filter((e) => e.event === 'send' && e.id === s.id).length, sendsBefore);
  assert.deepEqual(reads, readsBefore);
  assert.deepEqual(readdirSync(dataDir).sort(), dataEntries);
  assert.deepEqual(readdirSync(sessionsDir).sort(), sessionDirs);

  const settled = event(s.id, 'settled');
  const requestId = host.send({ type: 'send', id: s.id, text: 'continue after warm' });
  const initialized = await waitFor(
    () => observations().find((e) => e.event === 'init' && e.id === s.id && e.pid === warm.pid),
    'warm worker did not receive init',
  );
  assert.equal(initialized.pid, warm.pid);
  assert.equal(initialized.dataDir, dataDir);
  const sent = await waitFor(
    () => observations().find((e) => e.event === 'send' && e.id === requestId && e.pid === warm.pid),
    'send was not delivered to the warm worker',
  );
  assert.equal(sent.pid, warm.pid);
  await settled;
  assert.equal(boots().length, bootsBefore + 1);
  await host.release(s.id);
  await waitExited(warm.pid);
});

test('prepareSession recycles the previous warm worker on switch and close leaves no worker behind', async (t) => {
  const f = fixture(t);
  const { host, observations, event } = f;
  const a = await fileSession(f, {}, 'first session turn');
  const b = await fileSession(f, {}, 'second session turn');
  const boots = () => observations().filter((e) => e.event === 'boot');
  const bootsBefore = boots().length;

  host.prepareSession(a.id);
  const warmA = await waitFor(() => {
    const list = boots();
    return list.length > bootsBefore ? list[list.length - 1] : undefined;
  }, 'first prepared worker boot was not observed');
  assert.equal(warmA.preload, true);
  assert.equal(warmA.workspace, a.workspace);
  assert.equal(warmA.dataDir, host.catalog.dir(a.id));
  const warmChild = preloadedWorker(host)?.child;
  assert.ok(warmChild);
  const recycled = once(warmChild, 'exit', { signal: AbortSignal.timeout(5000) });

  host.prepareSession(b.id);
  await recycled;
  const warmB = await waitFor(() => {
    const list = boots();
    return list.length > bootsBefore + 1 ? list[list.length - 1] : undefined;
  }, 'second prepared worker boot was not observed');
  assert.equal(warmB.preload, true);
  assert.equal(warmB.workspace, b.workspace);
  assert.equal(warmB.dataDir, host.catalog.dir(b.id));
  assert.notEqual(warmB.pid, warmA.pid);
  await waitExited(warmA.pid);
  assert.equal(preloadedWorker(host)?.id, b.id);
  assert.equal(preloadedWorker(host)?.child.pid, warmB.pid);

  const settled = event(b.id, 'settled');
  const requestId = host.send({ type: 'send', id: b.id, text: 'second session follow-up' });
  const initialized = await waitFor(
    () => observations().find((e) => e.event === 'init' && e.id === b.id && e.pid === warmB.pid),
    'second session did not consume its own warm worker',
  );
  assert.equal(initialized.pid, warmB.pid);
  assert.equal(initialized.workspace, b.workspace);
  await waitFor(
    () => observations().find((e) => e.event === 'send' && e.id === requestId && e.pid === warmB.pid),
    'second session send was not delivered to its warm worker',
  );
  await settled;
  await host.release(b.id);
  await waitExited(warmB.pid);

  host.prepareSession(b.id);
  const warmClose = await waitFor(() => {
    const list = boots();
    return list.length > bootsBefore + 2 ? list[list.length - 1] : undefined;
  }, 'worker prepared before close was not observed');
  assert.equal(warmClose.preload, true);
  await host.close();
  await waitExited(warmClose.pid);
  assert.equal(preloadedWorker(host), undefined);
  for (const pid of new Set(boots().map((e) => e.pid))) await waitExited(pid);
});

test('prepareSession admits the managed main assistant with its simulated binding and permissions', async (t) => {
  const f = fixture(t);
  const { host, observations } = f;
  const assistant = host.create({ kind: 'assistant', profileId: 'first' });
  host.extension.managed = (s) => s.id === assistant.id && s.kind === 'assistant';
  assert.equal(assistant.profileId, 'first');
  assert.equal(assistant.model, 'fixture-first');
  const view = host.view(assistant.id);
  assert.equal(view.session.managed, true);
  assert.equal(view.session.permission, 'ask');

  await completeTurn(f, assistant, 'assistant history turn');
  const stored = host.catalog.get(assistant.id);
  const file = stored.file;
  assert.ok(file);
  assert.equal(existsSync(file), true);
  const dataDir = host.catalog.dir(assistant.id);
  const boots = () => observations().filter((e) => e.event === 'boot');
  const bootsBefore = boots().length;
  const initsBefore = observations().filter((e) => e.event === 'init' && e.id === assistant.id).length;

  host.prepareSession(assistant.id);
  const warm = await waitFor(() => {
    const list = boots();
    return list.length > bootsBefore ? list[list.length - 1] : undefined;
  }, 'assistant prepared worker boot was not observed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(boots().length, bootsBefore + 1);
  assert.equal(warm.preload, true);
  assert.equal(warm.workspace, assistant.workspace);
  assert.equal(warm.dataDir, dataDir);
  assert.equal(observations().filter((e) => e.event === 'init' && e.id === assistant.id).length, initsBefore);
  assert.equal(preloadedWorker(host)?.id, assistant.id);
  assert.equal(preloadedWorker(host)?.child.pid, warm.pid);

  const settled = f.event(assistant.id, 'settled');
  host.send({ type: 'send', id: assistant.id, text: 'assistant follow-up' });
  const initialized = await waitFor(
    () => observations().find((e) => e.event === 'init' && e.id === assistant.id && e.pid === warm.pid),
    'assistant did not consume its warm worker',
  );
  assert.equal(initialized.pid, warm.pid);
  assert.equal(initialized.model, 'fixture-first');
  assert.equal(host.view(assistant.id).session.permission, 'ask');
  await settled;
  await host.release(assistant.id);
  await waitExited(warm.pid);
});

test('A06 a worker without durable effects cannot receive even a buffered send', async t => {
  const f = fixture(t, true);
  const { id } = f.host.create({});
  const request = f.host.send({ type: 'send', id, text: 'do not post to an old worker' });
  await waitFor(() => f.host.catalog.get(id).status === 'interrupted' ? true : undefined, 'worker mismatch');
  const view = f.host.view(id);
  assert.match(view.session.error ?? '', /操作回执/);
  assert.deepEqual(view.queue.map(q => [q.id,q.status]), [[request,'uncertain']]);
  assert.equal(f.observations().filter(e => e.event === 'send').length, 0);
  assert.equal(f.host.catalog.db.prepare('SELECT phase FROM pi_input_handoffs WHERE request_id=?').get(request)?.phase,
    'admitted');
});
