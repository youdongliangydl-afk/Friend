import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';

const apiKey = 'job-fixture-secret-key';
// Publish the complete PID atomically. Shell redirection creates an empty
// file before echo writes, and the shutdown assertion can race that gap.
const command = 'printf started; sleep 30 & echo $! > child.pid.tmp && mv child.pid.tmp child.pid; wait';
const signal = new AbortController().signal;
function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
async function until(condition: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (condition()) return;
    await delay(30);
  }
  assert.fail('Timed out waiting for ' + condition.toString());
}

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-jobs-')));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
  const actions: ({ name: string; args: object } | string)[] = [];
  const sent: string[][] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, model } = JSON.parse(body);
    sent.push((tools ?? []).map((item: { function: { name: string } }) => item.function.name));
    const action = actions.shift() ?? 'done';
    const message =
      typeof action === 'string'
        ? { content: action }
        : {
            tool_calls: [
              {
                index: 0,
                id: 'call_' + sent.length,
                type: 'function',
                function: { name: action.name, arguments: JSON.stringify(action.args) },
              },
            ],
          };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { delta: { role: 'assistant', ...message }, finish_reason: null },
      { delta: {}, finish_reason: typeof action === 'string' ? 'stop' : 'tool_calls' },
    ]) {
      res.write(
        'data: ' + JSON.stringify({ id: 'fixture', model, choices: [{ index: 0, ...choice }] }) + '\n\n',
      );
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const worker = join(base, 'worker.mjs');
  writeFileSync(
    worker,
    `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`,
  );
  const host = new PiHost(
    join(base, 'data'),
    worker,
    {
      get: () => ({
        profiles: [{ id: 'default', active: true, locked: false, model: 'fixture', baseUrl }],
        permission: 'ask',
        defaultMode: 'steer',
        webProvider: 'duckduckgo',
        webConfigured: false,
      }),
      model: () => ({ model: 'fixture', baseUrl, apiKey }),
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  t.after(async () => {
    coordinator.close();
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(base, { recursive: true, force: true });
  });
  const chat = host.create({ workspace });
  const send = (text: string) => host.send({ type: 'send', id: chat.id, text });
  const idle = () => until(() => host.catalog.get(chat.id).status === 'idle');
  return { host, coordinator, chat, workspace, base, actions, sent, send, idle };
}

test('real Pi job starts after exact approval, survives a settled turn, and a later tool stops only that group', async (t) => {
  const { host, chat, workspace, actions, sent, send, idle } = await fixture(t);
  const events: string[] = [];
  host.jobs.onChange = (session) => events.push(session);
  actions.push({ name: 'start_job', args: { command } }, { name: 'list_jobs', args: {} }, 'working');
  send('background');
  await until(() => host.pending(chat.id).length > 0);
  const [approval] = host.pending(chat.id);
  assert.equal(approval.risk, 'execute');
  assert.equal(approval.tool, 'start_job');
  assert.equal(approval.callId, 'call_1');
  assert.equal(approval.detail, command);
  assert.equal(approval.target, workspace);
  assert.deepEqual(host.jobs.list(chat.id), []);
  host.answer(chat.id, approval.id, true);
  await idle();
  assert.ok(sent[0].includes('run_shell') && sent[0].includes('start_job'));
  const [job] = host.jobs.list(chat.id);
  assert.equal(job.status, 'running');
  assert.equal('output' in job, false);
  await until(
    () => existsSync(join(workspace, 'child.pid')) && host.jobs.read(chat.id, job.jobId).output === 'started',
  );
  const pid = Number(readFileSync(join(workspace, 'child.pid'), 'utf8'));
  assert.ok(pid > 0 && !gone(pid));
  const other = host.create({ workspace });
  assert.deepEqual(host.jobs.list(other.id), []);
  await assert.rejects(host.jobs.stop(other.id, job.jobId), /当前会话/);
  actions.push(
    { name: 'read_job', args: { jobId: job.jobId, maxChars: 4 } },
    { name: 'stop_job', args: { jobId: job.jobId } },
    { name: 'list_jobs', args: {} },
    'continued',
  );
  send('stop only that job');
  await idle();
  const view = host.view(chat.id);
  assert.match(view.messages.find((m) => m.tool === 'read_job')!.text, /"output":"star","truncated":true/);
  assert.equal(view.messages.at(-1)?.text, 'continued');
  assert.equal(host.jobs.read(chat.id, job.jobId).status, 'stopped');
  await until(() => gone(pid));
  assert.deepEqual(events, [chat.id, chat.id]);
});

test('denial, invalid arguments, changed cwd, plan and noTerminal all fail closed', async (t) => {
  const { host, chat, workspace, base, actions, send, idle, sent } = await fixture(t);
  const file = join(workspace, 'proof');
  const action = { name: 'start_job', args: { command: 'touch proof' } };
  actions.push(action, 'denied');
  send('reject');
  await until(() => host.pending(chat.id).length > 0);
  host.answer(chat.id, host.pending(chat.id)[0].id, false);
  await idle();
  assert.ok(!existsSync(file));
  const start = () => host.jobs.call(chat.id, 'start_job', { command: 'touch proof' }, signal, 1);
  symlinkSync(base, join(workspace, 'outside'));
  for (const args of [
    { cwd: 'outside' },
    { timeoutMs: 0 },
    { command: 'sudo true' },
    { unexpected: true },
    { command: 'echo ' + apiKey },
  ])
    actions.push({ name: 'start_job', args: { command: 'touch proof', ...args } });
  actions.push('blocked');
  send('invalid');
  await idle();
  assert.ok(!existsSync(file) && !existsSync(join(base, 'proof')));
  assert.ok(
    host
      .view(chat.id)
      .messages.filter((m) => m.tool === 'start_job')
      .every((m) => m.error),
  );
  const dir = join(workspace, 'dir');
  mkdirSync(dir);
  actions.push({ name: 'start_job', args: { command: 'touch proof', cwd: 'dir' } }, 'refused');
  send('directory replacement');
  await until(() => host.pending(chat.id).length > 0);
  renameSync(dir, dir + '-old');
  mkdirSync(dir);
  host.answer(chat.id, host.pending(chat.id)[0].id, true);
  await idle();
  assert.ok(!existsSync(join(dir, 'proof')));
  host.extension.terminalBlocked = () => true;
  actions.push(action, 'restricted');
  send('noTerminal');
  await idle();
  await assert.rejects(start(), /不可使用/);
  assert.ok(!sent.at(-1)?.includes('start_job'));
  host.extension.terminalBlocked = () => false;
  await host.update(chat.id, { workMode: 'plan' });
  actions.push(action, 'plan');
  send('plan');
  await idle();
  assert.ok(!sent.at(-1)?.includes('start_job'));
  await assert.rejects(start(), /不可使用/);
  assert.equal(host.jobs.list(chat.id).length, 0);
  assert.ok(!existsSync(file));
});

test('bounded output, redaction, timeout, group cleanup on project change and session cap', async (t) => {
  const { host, chat, workspace, base, send, idle, actions } = await fixture(t);
  await host.update(chat.id, { permission: 'allPermissions' });
  const start = (command: string, timeoutMs?: number) => ({
    name: 'start_job',
    args: { command, ...(timeoutMs && { timeoutMs }) },
  });
  writeFileSync(join(workspace, 'fake.txt'), apiKey);
  actions.push(
    start('cat fake.txt; printf " stderr " >&2; head -c 90000 /dev/zero | tr "\\000" a; exit 17'),
    'dumped',
  );
  send('dump');
  await idle();
  const [dump] = host.jobs.list(chat.id);
  await until(() => host.jobs.read(chat.id, dump.jobId).status === 'failed');
  const output = host.jobs.read(chat.id, dump.jobId);
  assert.equal(output.exitCode, 17);
  assert.ok(output.truncated && output.output.length <= 65_536);
  assert.ok(!output.output.includes(apiKey));
  assert.match(output.output, /已隐藏/);
  actions.push(
    start('sleep 30', 2000),
    start(command),
    start('sleep 30'),
    start('touch over-cap'),
    'started',
  );
  send('concurrent');
  await idle();
  const [extra, survivor, timed] = host.jobs.list(chat.id);
  assert.ok(!existsSync(join(workspace, 'over-cap')));
  assert.match(
    host
      .view(chat.id)
      .messages.filter((m) => m.tool === 'start_job')
      .at(-1)!.text,
    /并发/,
  );
  assert.equal((await host.jobs.stop(chat.id, extra.jobId)).status, 'stopped');
  await until(() => host.jobs.read(chat.id, timed.jobId).status === 'timeout');
  assert.equal(host.jobs.read(chat.id, survivor.jobId).status, 'running');
  const pid = Number(readFileSync(join(workspace, 'child.pid'), 'utf8'));
  assert.ok(pid > 0 && !gone(pid));
  const target = join(base, 'new');
  mkdirSync(target);
  await host.switchProject(chat.id, { workspace: target, temporary: false }, () => {});
  assert.deepEqual(host.jobs.list(chat.id), []);
  await until(() => gone(pid));
});

test('managed ordinary task gets manager approval and the manager has no shell jobs', async (t) => {
  const { host, coordinator, actions } = await fixture(t);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  assert.ok(!host.extension.tools!(owner).some((tool) => tool.name === 'start_job'));
  actions.push({ name: 'start_job', args: { command: 'printf managed' } }, 'result');
  const assignment = await manager.call(
    owner,
    'task_create',
    { title: 'Managed test', goal: 'Run command' },
    signal,
  );
  assert.ok('sessionId' in assignment);
  const id = assignment.sessionId;
  await until(() => host.jobs.list(id)[0]?.status === 'completed');
  const [job] = host.jobs.list(id);
  assert.equal(host.jobs.read(id, job.jobId).output, 'managed');
  const row = host.catalog.db.prepare("SELECT actor FROM decisions WHERE sid=? AND tool='start_job'").get(id);
  assert.equal(row?.actor, 'manager');
});

test('a managed noTerminal task cannot launch a fabricated job tool call', async (t) => {
  const { host, coordinator, actions, sent } = await fixture(t);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  actions.push({ name: 'start_job', args: { command: 'touch forbidden' } }, 'restricted');
  const assignment = await manager.call(
    owner,
    'task_create',
    { title: 'Read', goal: 'Use built-ins only', noTerminal: true },
    signal,
  );
  assert.ok('sessionId' in assignment);
  const id = assignment.sessionId;
  await until(() => host.catalog.get(id).status === 'idle' && sent.length >= 2);
  assert.ok(!sent[0].includes('start_job') && !sent[0].includes('run_shell'));
  assert.ok(!existsSync(join(host.catalog.get(id).workspace, 'forbidden')));
  assert.ok(!host.jobs.active(id));
  assert.equal(
    host.catalog.db.prepare("SELECT actor FROM decisions WHERE sid=? AND tool='start_job'").get(id),
    undefined,
  );
});

test('host shutdown reaps the command group and never passes through private env vars', async (t) => {
  const { host, coordinator, chat, workspace, actions, send, idle } = await fixture(t);
  process.env.FRIEND_JOB_TEST_CREDENTIAL = 'not-a-real-key';
  t.after(() => {
    delete process.env.FRIEND_JOB_TEST_CREDENTIAL;
  });
  await host.update(chat.id, { permission: 'allPermissions' });
  actions.push(
    { name: 'start_job', args: { command: 'printf "%s" "$FRIEND_JOB_TEST_CREDENTIAL"; ' + command } },
    'done',
  );
  send('shutdown');
  await idle();
  const [job] = host.jobs.list(chat.id);
  await until(() => existsSync(join(workspace, 'child.pid')));
  assert.equal(host.jobs.read(chat.id, job.jobId).output, 'started');
  const pid = Number(readFileSync(join(workspace, 'child.pid'), 'utf8'));
  assert.ok(pid > 0 && !gone(pid));
  coordinator.close();
  await host.close();
  await until(() => gone(pid));
});

const skipProject = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');

test('a real managed background command retains a conflict and exposes it only to its originating session', { skip: skipProject }, async (t) => {
  const { host, coordinator, chat, workspace, actions } = await fixture(t);
  const file = join(workspace, 'shared.txt');
  writeFileSync(file, 'initial user work');
  actions.push({ name: 'start_job', args: { command: 'printf draft > shared.txt; printf staging; sleep 0.8' } }, 'managed job');
  coordinator.manager.adopt(chat.id, 'Run a local staged command');
  await until(() => {
    const [job] = host.jobs.list(chat.id);
    return !!job && host.jobs.read(chat.id, job.jobId).output === 'staging';
  });
  assert.equal(readFileSync(file, 'utf8'), 'initial user work');
  writeFileSync(file, 'later user work');
  const [running] = host.jobs.list(chat.id);
  await until(() => host.jobs.read(chat.id, running.jobId).status === 'failed');
  const result = host.jobs.read(chat.id, running.jobId);
  assert.equal(result.exitCode, 0);
  assert.equal(result.projectChange?.status, 'conflict');
  assert.equal(readFileSync(file, 'utf8'), 'later user work');
  assert.equal(readFileSync(join(result.projectChange!.recovery!, 'draft', 'shared.txt'), 'utf8'), 'draft');
  const peer = host.create({ workspace });
  assert.throws(() => host.jobs.read(peer.id, running.jobId), /当前会话/);
});

test('managed foreground shell revalidates authority through host and records the test of the integrated version', { skip: skipProject }, async (t) => {
  const { host, coordinator, chat, workspace, actions, idle } = await fixture(t);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'grep -x integrated result.txt' } }));
  actions.push(
    { name: 'run_shell', args: { command: 'printf integrated > result.txt' } },
    { name: 'run_tests', args: {} },
    'completed',
  );
  coordinator.manager.adopt(chat.id, 'Produce and verify an integrated artifact');
  await idle();
  const messages = host.view(chat.id).messages;
  const shell = messages.find((message) => message.tool === 'run_shell');
  const tested = messages.find((message) => message.tool === 'run_tests');
  assert.equal(shell?.projectChange?.status, 'integrated', shell?.text);
  assert.equal(shell?.error, false);
  assert.equal(tested?.error, false, tested?.text);
  assert.equal(tested?.projectTestVersion, shell?.projectChange?.integratedVersion);
  assert.equal(readFileSync(join(workspace, 'result.txt'), 'utf8'), 'integrated');
});

test('taking over during a managed foreground shell keeps the staged candidate without applying the old permission', { skip: skipProject }, async (t) => {
  const { host, coordinator, chat, workspace, actions, idle } = await fixture(t);
  actions.push({ name: 'run_shell', args: { command: 'printf candidate > held.txt; sleep 0.7' } }, 'settled');
  const taskId = coordinator.manager.adopt(chat.id, 'Prepare a guarded candidate');
  const recovery = join(host.root, 'project-recovery', chat.id);
  await until(() => existsSync(recovery) && readdirSync(recovery).some((name) => existsSync(join(recovery, name, 'draft', 'held.txt'))));
  coordinator.manager.control({ type: 'task', taskId, op: 'takeover' });
  await idle();
  const shell = host.view(chat.id).messages.find((message) => message.tool === 'run_shell');
  assert.equal(shell?.projectChange?.status, 'conflict', shell?.text);
  assert.equal(existsSync(join(workspace, 'held.txt')), false);
  assert.equal(readFileSync(join(shell!.projectChange!.recovery!, 'draft', 'held.txt'), 'utf8'), 'candidate');
});

test('a background command cannot inherit publication rights granted after dispatch', { skip: skipProject }, async (t) => {
  const { host, coordinator, chat, workspace, actions } = await fixture(t);
  let allowed = false;
  const previous = host.extension.canPublishProject;
  host.extension.canPublishProject = (s,changed,paths) =>
    (!changed || allowed) && previous?.(s,changed,paths) !== false;
  actions.push({ name: 'start_job', args: { command: 'printf draft > late.txt; printf staged; sleep 1' } }, 'done');
  coordinator.manager.adopt(chat.id, 'Run a read-only calculation');
  await until(() => {
    const [job] = host.jobs.list(chat.id);
    return !!job && host.jobs.read(chat.id,job.jobId).output === 'staged';
  });
  allowed = true;
  const [job] = host.jobs.list(chat.id);
  await until(() => host.jobs.read(chat.id,job.jobId).status === 'failed');
  assert.equal(host.jobs.read(chat.id,job.jobId).projectChange?.status,'conflict');
  assert.equal(existsSync(join(workspace,'late.txt')),false);
});
