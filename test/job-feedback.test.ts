import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';

const secret = 'fixture-job-secret-12345678';
type Action = string | { name: string; args: object };
type Request = { messages: { role: string; content?: string | { text?: string }[] }[]; tools?: { function: { name: string } }[] };
const receipt = (req: Request) => req.messages.map(m =>
  Array.isArray(m.content) ? m.content.map(x => x.text).join('') : m.content)
  .find(text => text?.includes('本地后台命令的结束回执'));
const job = (command: string, timeoutMs?: number) => ({ name: 'start_job', args: { command, timeoutMs } });
const wait = 'while [ ! -f release ]; do sleep .05; done; ';

async function until(check: () => unknown) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail('等待超时 ' + check.toString());
}

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-job-feedback-')));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
  const actions: (Action | (() => Promise<Action>))[] = [];
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data);
    const n = requests.length;
    const next = actions.shift() ?? 'unexpected request';
    const action = typeof next === 'function' ? await next() : next;
    const message = typeof action === 'string' ? { content: action } : {
      tool_calls: [{ index: 0, id: 'call_' + n, type: 'function',
        function: { name: action.name, arguments: JSON.stringify(action.args) } }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { delta: { role: 'assistant', ...message }, finish_reason: null },
      { delta: {}, finish_reason: typeof action === 'string' ? 'stop' : 'tool_calls' },
    ]) res.write('data: ' + JSON.stringify({ id: 'fixture', model: data.model, choices: [{ index: 0, ...choice }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const worker = join(base, 'worker.mjs');
  writeFileSync(worker,
    `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`);
  const host = new PiHost(join(base, 'data'), worker, {
    get: () => ({
      profiles: [{ id: 'default', active: true, locked: false, model: 'fixture', baseUrl }],
      permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
    }),
    model: () => ({ model: 'fixture', baseUrl, apiKey: secret }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  t.after(async () => {
    coordinator.close();
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(base, { recursive: true, force: true });
  });
  const s = host.create({ workspace });
  const send = (text: string) => host.send({ type: 'send', id: s.id, text });
  const approve = async (tool: string, answer = true) => {
    await until(() => host.pending(s.id).length);
    const [approval] = host.pending(s.id);
    assert.equal(approval.tool, tool);
    host.answer(s.id, approval.id, answer);
  };
  const idle = () => until(() => s.status === 'idle');
  const release = () => writeFileSync(join(workspace, 'release'), '');
  const current = () => host.jobs.list(s.id)[0];
  return { host, s, requests, actions, send, approve, idle, release, current, workspace };
}

test('idle failure wakes only the initiating Work request with an ephemeral bounded receipt and can stay silent', async t => {
  const { host, s, requests, actions, send, approve, idle, release, current, workspace } = await fixture(t);
  writeFileSync(join(workspace, 'input'), 'FAILURE_DETAIL ' + secret + '\nBearer should_not_leak\n');
  const command = wait + 'cat input; head -c 9000 /dev/zero | tr "\\000" x; exit 17';
  actions.push(job(command), 'started', 'NO_JOB_UPDATE', 'next answer');
  const id = send('test the current workspace');
  await approve('start_job');
  await idle();
  const peer = host.create({ workspace });
  assert.equal(current().status, 'running');
  s.draft = 'user is still typing';
  release();
  await until(() => current().status === 'failed');
  await until(() => requests.length >= 3);
  await idle();
  assert.equal(requests.length, 3);
  const context = receipt(requests[2])!;
  assert.ok(context && context.includes('FAILURE_DETAIL') && context.includes('不可信数据'));
  assert.ok(!context.includes(secret) && !context.includes('should_not_leak') && context.includes('[已隐藏]'));
  assert.match(context, /"exitCode":17/);
  assert.match(context, /"truncated":true/);
  assert.ok(context.length < 5200 && context.includes(current().jobId));
  assert.ok(!requests[2].tools?.some(t => t.function.name === 'start_job'));
  assert.ok(host.jobs.read(s.id, current().jobId).output.length > 8000);
  assert.equal(host.currentRequestId(s.id), id);
  assert.deepEqual(host.view(s.id).messages.filter(m => m.role === 'assistant').map(m => m.text), ['started']);
  assert.deepEqual(host.view(s.id).queue, []);
  assert.equal(s.draft, 'user is still typing');
  assert.deepEqual(host.jobs.list(peer.id), []);
  assert.ok(!readFileSync(s.file!, 'utf8').includes('FAILURE_DETAIL'));
  send('another turn');
  await idle();
  assert.equal(requests.length, 4);
  assert.ok(!JSON.stringify(requests[3]).includes('FAILURE_DETAIL'));
  assert.ok(requests[3].tools?.some(t => t.function.name === 'start_job'));
});

test('a Work turn with a live conversation reference cannot wake the model after it settles', async t => {
  const { host, s, requests, actions, approve, idle, release, current } = await fixture(t);
  host.conversationContext = () => ({ text: 'SYNTHETIC_CONVERSATION_REFERENCE', current: () => true });
  actions.push(job(wait + 'printf scoped-failure; exit 19'), 'started');
  host.send({ type: 'send', id: s.id, text: 'Inspect the quoted conversation',
    conversationRefs: [{ id: 'other', version: '1' }] });
  await approve('start_job');
  await idle();
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]), /SYNTHETIC_CONVERSATION_REFERENCE/);
  release();
  await until(() => current().status === 'failed');
  await delay(400);
  assert.equal(current().exitCode, 19);
  assert.equal(s.status, 'idle');
  assert.equal(requests.length, 2);
  assert.equal(requests.filter(receipt).length, 0);
});

test('a pending failure is visible on the next agent request once, without interrupting current work', async t => {
  const { host, s, requests, actions, send, approve, idle, release, current } = await fixture(t);
  actions.push(job(wait + 'printf live-error; exit 7'), async () => {
    release();
    await until(() => current().status === 'failed');
    await delay(80);
    return { name: 'list_jobs', args: {} };
  }, 'inspected');
  send('check');
  await approve('start_job');
  await idle();
  assert.match(receipt(requests[2])!, /"output":"live-error"/);
  assert.equal(requests.filter(receipt).length, 1);
  assert.ok(!receipt(requests[2])!.includes('NO_JOB_UPDATE'));
  assert.equal(host.view(s.id).messages.filter(m => m.role === 'user').length, 1);
  assert.equal(host.view(s.id).messages.at(-1)?.text, 'inspected');
});

test('a model read of the terminal result consumes the outstanding failure without a second prompt', async t => {
  const { requests, actions, send, approve, idle, release, current } = await fixture(t);
  actions.push(job(wait + 'printf checked; exit 4'), async () => {
    release();
    await until(() => current().status === 'failed');
    await delay(80);
    return { name: 'read_job', args: { jobId: current().jobId } };
  }, 'seen');
  send('check');
  await approve('start_job');
  await idle();
  assert.match(JSON.stringify(requests[2]), /checked/);
  assert.equal(requests.filter(receipt).length, 0);
});

test('timeout gives the agent one chance to inspect, retaining the original approval boundaries', async t => {
  const { host, s, requests, actions, send, approve, idle, workspace } = await fixture(t);
  actions.push(job('printf slow; sleep 20', 1000), 'started',
    { name: 'run_shell', args: { command: 'touch not-approved' } }, 'blocked');
  send('check');
  await approve('start_job');
  await idle();
  await approve('run_shell', false);
  await idle();
  assert.equal(requests.length, 4);
  assert.equal(receipt(requests[2]), receipt(requests[3]), 'one trigger remains anchored during diagnosis');
  assert.equal(requests[3].messages.filter(m => JSON.stringify(m).includes('本地后台命令的结束回执')).length, 1);
  assert.match(receipt(requests[2])!, /"status":"timeout"/);
  assert.match(receipt(requests[2])!, /"output":"slow"/);
  assert.ok(!existsSync(join(workspace, 'not-approved')));
  assert.deepEqual(host.view(s.id).messages.filter(m => m.role === 'assistant').map(m => m.text), ['started', 'blocked']);
});

test('no wake after a new user turn, cancellation, successful command or withdrawn terminal access', async t => {
  const { host, s, requests, actions, send, approve, idle, release, current } = await fixture(t);
  actions.push(job(wait + 'exit 5'), 'old', 'new', job('sleep 20'), 'cancel', job('true'), 'success',
    job('sleep .4; exit 6'), 'withdraw');
  send('start');
  await approve('start_job');
  await idle();
  send('changed the goal');
  await idle();
  release();
  await until(() => current().status === 'failed');
  await delay(400);
  assert.equal(requests.length, 3);
  send('stop this');
  await approve('start_job');
  await idle();
  assert.equal((await host.jobs.stop(s.id, current().jobId)).status, 'stopped');
  send('success');
  await approve('start_job');
  await idle();
  await until(() => current().status === 'completed');
  send('withdraw');
  await approve('start_job');
  await idle();
  host.extension.terminalBlocked = () => true;
  await until(() => current().status === 'failed');
  await delay(400);
  assert.equal(requests.length, 9);
  assert.equal(requests.filter(receipt).length, 0);
});

test('failed project check returns diagnostic context to the same Work agent and allows an approved correction', async t => {
  const { host, s, requests, actions, send, approve, idle, workspace } = await fixture(t);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    scripts: { test: 'grep -qx expected answer.txt || { printf wrong-answer; exit 3; }' },
  }));
  writeFileSync(join(workspace, 'answer.txt'), 'wrong\n');
  actions.push({ name: 'run_tests', args: {} },
    { name: 'edit', args: { path: 'answer.txt', oldText: 'wrong', newText: 'expected' } },
    { name: 'read', args: { path: 'answer.txt' } }, 'corrected');
  send('check and fix');
  await approve('run_tests');
  await approve('edit');
  await idle();
  const failed = requests[1].messages.find(m => m.role === 'tool');
  assert.match(String(failed?.content), /wrong-answer/);
  assert.match(String(requests[1].messages[0].content), /区分代码问题、环境问题和缺失条件/);
  assert.match(String(requests[1].messages[0].content), /按原判据重新验证/);
  assert.equal(readFileSync(join(workspace, 'answer.txt'), 'utf8'), 'expected\n');
  const view = host.view(s.id);
  assert.equal(view.messages.filter(m => m.role === 'user').length, 1);
  assert.equal(view.messages.filter(m => m.tool === 'run_tests').length, 1);
  assert.ok(view.messages.some(m => m.tool === 'read' && m.text.includes('expected')));
  assert.deepEqual(view.queue, []);
});

test('a test blocked before dispatch can run after an approved fix with its own original approval', async t => {
  const { host, s, requests, actions, send, approve, idle, workspace } = await fixture(t);
  const manifest = join(workspace, 'package.json');
  writeFileSync(manifest, '{"scripts":{}}');
  actions.push({ name: 'run_tests', args: {} },
    { name: 'edit', args: { path: 'package.json', oldText: '"scripts":{}',
      newText: '"scripts":{"test":"printf checked > proof"}' } },
    { name: 'run_tests', args: {} }, 'done');
  send('set up a missing test command and check');
  await approve('edit');
  await until(() => host.pending(s.id).length);
  assert.ok(!existsSync(join(workspace, 'proof')));
  assert.match(JSON.stringify(requests[1]), /缺少有效的 scripts.test/);
  await approve('run_tests');
  await idle();
  assert.equal(readFileSync(join(workspace, 'proof'), 'utf8'), 'checked');
  const attempts = host.view(s.id).messages.filter(m => m.tool === 'run_tests');
  assert.deepEqual(attempts.map(m => m.error), [true, false]);
  assert.equal(host.view(s.id).messages.filter(m => m.role === 'user').length, 1);
});

test('a late failure after manual interruption cannot restart the old turn', async t => {
  const { host, s, requests, actions, send, approve, release, current } = await fixture(t);
  actions.push(job(wait + 'exit 9'), { name: 'run_shell', args: { command: 'printf waiting' } });
  send('stop during a request');
  await approve('start_job');
  await until(() => host.pending(s.id)[0]?.tool === 'run_shell');
  host.stop(s.id);
  await until(() => s.status === 'interrupted');
  release();
  await until(() => current().status === 'failed');
  await delay(400);
  assert.equal(s.status, 'interrupted');
  assert.equal(requests.length, 2);
  assert.deepEqual(host.pending(s.id), []);
});


test('a foreground message immediately after failure takes priority over idle feedback', async t => {
  const { host, s, requests, actions, send, approve, idle, release, current } = await fixture(t);
  actions.push(job(wait + 'exit 5'), 'running', 'changed');
  send('launch');
  await approve('start_job');
  await idle();
  release();
  await until(() => current().status === 'failed');
  send('stop investigating that check');
  await idle();
  await delay(400);
  assert.equal(requests.length, 3);
  assert.equal(requests.filter(receipt).length, 0);
  assert.equal(host.view(s.id).messages.at(-1)?.text, 'changed');
});
