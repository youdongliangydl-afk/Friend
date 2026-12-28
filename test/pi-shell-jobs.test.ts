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

async function fixture(t: TestContext, resources?: import('../src/pi/resources').PiResources) {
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
      ...(resources && { resources: () => resources }),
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

async function approveExact(host: PiHost, coordinator: Coordinator, tool: string) {
  const owner = coordinator.manager.id!;
  await until(() => host.view(owner).pending.length > 0);
  const [request] = host.view(owner).pending;
  assert.equal(request.tool, tool);
  host.answer(owner, request.id, true);
}

const skipProject = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');

test('a real managed background command retains a conflict and exposes it only to its originating session', { skip: skipProject }, async (t) => {
  const { host, coordinator, chat, workspace, actions } = await fixture(t);
  const file = join(workspace, 'shared.txt');
  writeFileSync(file, 'initial user work');
  actions.push({ name: 'start_job', args: { command: 'printf draft > shared.txt; printf staging; sleep 0.8' } }, 'managed job');
  coordinator.manager.adopt(chat.id, 'Run a local staged command', ['execute', 'write']);
  await approveExact(host, coordinator, 'start_job');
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
  coordinator.manager.adopt(chat.id, 'Produce and verify an integrated artifact', ['execute', 'write']);
  await approveExact(host, coordinator, 'run_shell');
  await approveExact(host, coordinator, 'run_tests');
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
  const taskId = coordinator.manager.adopt(chat.id, 'Prepare a guarded candidate', ['execute', 'write']);
  await approveExact(host, coordinator, 'run_shell');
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
  coordinator.manager.adopt(chat.id, 'Run a read-only calculation', ['execute', 'write']);
  await approveExact(host, coordinator, 'start_job');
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

test('adopting a real ordinary fork is read-only even after all permissions and a fabricated model write', async t => {
  const { host, coordinator, chat, workspace, actions, sent, send, idle } = await fixture(t);
  host.update(chat.id, { permission: 'allPermissions' });
  actions.push('The prepared answer belongs to this thread.');
  send('Keep this answer for a later comparison.');
  await idle();
  const id = await host.fork(chat.id);
  const fork = host.catalog.get(id);
  assert.equal(fork.parentId, chat.id);
  assert.equal(fork.permission, 'allPermissions');
  actions.push({ name: 'write', args: { path: 'denied.txt', content: 'must not exist' } }, 'finished');
  const task = await coordinator.adopt(id, 'Summarize the answer already in the thread.');
  await until(() => fork.status === 'idle');
  assert.deepEqual(sent[1], []);
  assert.equal(host.pending(id).length, 0);
  assert.equal(existsSync(join(workspace, 'denied.txt')), false);
  assert.equal(coordinator.manager.desktopAssignmentReadable(task, id), true);
  assert.equal(coordinator.manager.handoffPermissions(fork)?.length, 0);
  assert.equal(coordinator.manager.workProjectReadable(task), false);
  assert.equal(host.describe(fork).permission, 'ask');
  assert.equal(host.catalog.get(chat.id).kind, 'chat');
});

test('a selected handoff write needs a new Personal decision for each create and never inherits command rights', async t => {
  const { host, coordinator, chat, workspace, actions, sent, idle } = await fixture(t);
  const files = ['approved.txt', 'declined.txt'];
  for (const path of files) actions.push({ name: 'write', args: { path, content: 'draft' } });
  actions.push('finished');
  await coordinator.adopt(chat.id, 'Write the requested drafts.', ['write']);
  const owner = coordinator.manager.id!;
  await until(() => host.view(owner).pending.length === 1);
  const first = host.view(owner).pending[0];
  assert.equal(first.tool, 'write');
  assert.equal(first.target, join(workspace, files[0]));
  assert.equal(existsSync(first.target), false);
  assert.equal(sent[0].includes('write'), true);
  assert.equal(sent[0].some(tool => !['write','edit'].includes(tool)), false);
  assert.throws(() => host.answer(chat.id, first.id, true));
  host.answer(owner, first.id, true);
  await until(() => host.view(owner).pending.length === 1);
  const second = host.view(owner).pending[0];
  assert.notEqual(first.id, second.id);
  assert.throws(() => host.answer(owner, first.id, true));
  assert.equal(second.target, join(workspace, files[1]));
  host.answer(owner, second.id, false);
  await idle();
  assert.equal(readFileSync(first.target, 'utf8'), 'draft');
  assert.equal(existsSync(second.target), false);
});

test('taking back an adopted task makes the old confirmation unusable', async t => {
  const { host, coordinator, chat, workspace, actions } = await fixture(t);
  actions.push({ name: 'write', args: { path: 'pending.txt', content: 'draft' } }, 'done');
  const taskId = await coordinator.adopt(chat.id, 'Prepare a draft', ['write']);
  const owner = coordinator.manager.id!;
  await until(() => host.view(owner).pending.length === 1);
  const ticket = host.view(owner).pending[0];
  await coordinator.control({ type: 'task', taskId, op: 'takeover' });
  assert.throws(() => host.answer(owner, ticket.id, true));
  assert.equal(host.view(owner).pending.length, 0);
  assert.equal(existsSync(join(workspace, 'pending.txt')), false);
});

test('a command-only handoff in a temporary workspace cannot publish a new file', { skip: skipProject }, async t => {
  const { host, coordinator, actions } = await fixture(t);
  const temporary = host.create();
  actions.push({ name: 'run_shell', args: { command: 'printf test > staged.txt' } }, 'finished');
  await coordinator.adopt(temporary.id, 'Run the proposed command without publication.', ['execute']);
  await approveExact(host, coordinator, 'run_shell');
  await until(() => temporary.status === 'idle');
  assert.equal(existsSync(join(temporary.workspace, 'staged.txt')), false);
  const shell = host.view(temporary.id).messages.find(m => m.tool === 'run_shell');
  assert.equal(shell?.projectChange?.status, 'conflict');
});

test('even an installed read-only MCP tool requires its own confirmation during an external handoff', async t => {
  const { host, coordinator, chat, actions, sent, idle } = await fixture(t, {
    mcpServers: [{ name: 'fixture', source: 'global', exposure: 'deferred', readOnlyTools: ['search_issues'],
      transport: { type: 'stdio', command: process.execPath, args: [join(import.meta.dirname, 'pi-mcp-fixture-server.mjs')] } }],
  });
  actions.push({ name: 'tool_search', args: { query: '*', server: 'fixture' } },
    { name: 'mcp_call', args: { server: 'fixture', tool: 'search_issues', arguments: { repo: 'local-only' } } },
    'finished');
  await coordinator.adopt(chat.id, 'Check the installed fixture with a one-off confirmation.', ['external']);
  await approveExact(host, coordinator, 'mcp_call');
  await idle();
  assert.deepEqual(sent[0].sort(), ['mcp_call', 'tool_search']);
  const receipt = host.view(chat.id).messages.find(m => m.tool === 'mcp_call');
  assert.equal(receipt?.error, false, receipt?.text);
  assert.match(receipt.text, /Safari/);
});

test('selecting a category cannot restore a disabled Work tool', async t => {
  const { host, coordinator, chat, workspace, actions, sent, idle } = await fixture(t);
  chat.disabledTools = ['write', 'edit'];
  host.catalog.save(chat);
  actions.push({ name: 'write', args: { path: 'forbidden.txt', content: 'never' } }, 'finished');
  await coordinator.adopt(chat.id, 'Request a new file.', ['write']);
  await idle();
  assert.deepEqual(sent[0], []);
  assert.equal(host.view(coordinator.manager.id!).pending.length, 0);
  assert.equal(existsSync(join(workspace, 'forbidden.txt')), false);
});
