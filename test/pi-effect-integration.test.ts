import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WorkspaceFiles } from '../src/tools/files';
import type { FromWorker } from '../src/pi/wire';
import { remoteJobTools } from '../src/pi/job-tools';
import { PiHost } from '../src/pi/host';
import { createPiResources } from '../src/pi/resources';

type Action = { name: string; args: Record<string, unknown>; callId?: string };

// A local SSE provider drives the real Pi worker and host. Only the receiver's
// file is used to count actual effects. A model turn or a log entry cannot prove one.
async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-effect-')));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const receiver = join(workspace, 'receiver');
  const resources = createPiResources(join(root, 'plugins'));
  resources.saveMcp(
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL('./pi-mcp-fixture-server.mjs', import.meta.url)),
            '--error-after-write',
            receiver,
          ],
        },
      },
    }),
  );
  let actions: Action[] = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    for await (const _chunk of req) {
      /* consume the scripted request */
    }
    const action = actions.shift();
    requests++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = action
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: action.callId ?? 'call_' + requests,
              type: 'function',
              function: { name: action.name, arguments: JSON.stringify(action.args) },
            },
          ],
        }
      : { role: 'assistant', content: 'fixture end' };
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: action ? 'tool_calls' : 'stop' },
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({ id: 'fixture', model: 'test', choices: [{ index: 0, ...choice }] }) +
          '\n\n',
      );
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {
    model: 'test',
    apiKey: 'synthetic-fixture-key',
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions',
  };
  const make = () =>
    new PiHost(
      join(root, 'profile'),
      fileURLToPath(new URL('../dist-pi/worker.mjs', import.meta.url)),
      {
        get: () => ({
          profiles: [
            { id: 'test', active: true, locked: false, model: config.model, baseUrl: config.baseUrl },
          ],
          defaultMode: 'steer',
          permission: 'allPermissions',
          webProvider: 'duckduckgo',
          webConfigured: false,
        }),
        model: () => config,
        web: () => ({ provider: 'duckduckgo' }),
        resources: resources.read,
      },
      () => {},
    );
  let host = make();
  const { id } = host.create({ workspace, title: 'Effect fixture' });
  t.after(async () => {
    await host.close();
    resources.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { force: true, recursive: true });
  });
  let boot = 0;
  return {
    get host() {
      return host;
    },
    id,
    receiver,
    workspace,
    get requests() {
      return requests;
    },
    killBeforeReceipt() {
      const receive = Reflect.get(host, 'receive');
      let killed = false;
      Reflect.set(
        host,
        'receive',
        function (session: unknown, runner: { child: ChildProcess }, event: FromWorker) {
          if (!killed && event.type === 'toolEffect' && event.command.phase === 'receipt') {
            killed = true;
            t.diagnostic(
              JSON.stringify({
                fault: 'SIGKILL before durable tool receipt',
                pid: runner.child.pid,
                operationId: event.command.operationId,
                actual: readFileSync(receiver, 'utf8'),
                requests,
              }),
            );
            runner.child.kill('SIGKILL');
            return;
          }
          receive.call(host, session, runner, event);
        },
      );
    },
    async restart() {
      await host.close();
      host = make();
      boot++;
    },
    read() {
      return existsSync(receiver) ? readFileSync(receiver, 'utf8') : '';
    },
    async run(input: string, ...steps: Action[]) {
      actions = [...steps];
      const requestId = host.send({ type: 'send', id, text: input });
      for (let i = 0; i < 1000; i++) {
        const s = host.catalog.get(id);
        if (!['starting', 'running', 'waiting'].includes(s.status)) {
          const view = host.view(id);
          const tools = view.messages.filter((m) => m.role === 'tool').slice(-steps.length);
          t.diagnostic(
            JSON.stringify({
              boot,
              input,
              requestId,
              requests,
              status: s.status,
              error: s.error,
              unresolved: view.unresolved,
              actual: this.read(),
              tools: tools.map((m) => ({
                name: m.tool,
                id: m.callId,
                status: m.outcome,
                message: m.text.slice(0, 180),
              })),
            }),
          );
          assert.equal(actions.length, 0, s.error);
          return view;
        }
        await delay(20);
      }
      throw Error('local scripted worker did not settle');
    },
  };
}

test('MCP error after publication stays blocked across two restarts and new call IDs', async (t) => {
  const f = await fixture(t);
  const search = { name: 'tool_search', args: { query: 'create_issue' } };
  const call = {
    name: 'mcp_call',
    args: {
      server: 'fixture',
      tool: 'create_issue',
      arguments: { repo: 'local', title: 'synthetic' },
    },
  };
  const first = await f.run('create one local issue', search, call);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    await f.run('verify the previous action', search, call);
  }
  assert.equal(f.read(), 'effect\n');
  assert.equal(first.unresolved?.length, 1);
  assert.deepEqual(f.host.catalog.unresolved(f.id), first.unresolved);
  f.host.catalog.verified(f.id, first.unresolved![0].id);
  await f.run('create a second local issue', search, call);
  assert.equal(f.read(), 'effect\neffect\n');
});

test('pending approval follows policy once, late answers and duplicate delivery do not repeat the command', async t => {
  const f = await fixture(t);
  f.host.update(f.id, {permission:'ask'});
  const action = {name:'run_shell',args:{command:'echo once >> receiver'}};
  const running = f.run('run once',action,action);
  for (let i=0;i<300 && !f.host.pending(f.id).length;i++) await delay(20);
  const request = f.host.pending(f.id)[0];
  assert.equal(request.tool,'run_shell');
  f.host.update(f.id,{permission:'auto'});
  assert.equal(f.host.pending(f.id)[0].id,request.id);
  f.host.update(f.id,{permission:'allPermissions'});
  assert.equal(f.host.pending(f.id).length,0);
  assert.throws(()=>f.host.answer(f.id,request.id,true),/已处理或已失效/);
  await running;
  assert.equal(f.read(),'once\n');
});

test('shell errors cannot repeat receiver effects on new tool IDs or across restarts', async (t) => {
  const f = await fixture(t);
  const action = { name: 'run_shell', args: { command: 'echo effect >> receiver; exit 2' } };
  await f.run('write once', action, action);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    await f.run('check previous result', action);
  }
  assert.equal(f.read(), 'effect\n');
});

test('repeated edit is reconciled against the committed object, fresh user intent is a separate operation', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.receiver, 'anchor');
  const action = { name: 'edit', args: { path: 'receiver', oldText: 'anchor', newText: 'anchor!' } };
  const first = await f.run('append once', action, action);
  const saved = f.read();
  await f.restart();
  await f.restart();
  await f.run('append a second time', action);
  assert.equal(saved, 'anchor!');
  assert.equal(first.messages.filter((m) => m.tool === 'edit').length, 2);
  assert.equal(f.read(), 'anchor!!');
});

for (const scenario of [
  'same object',
  'substituted bytes',
  'regranted',
  'revoked during readback',
] as const) {
  test('SIGKILL after edit, before receipt and two cold starts: ' + scenario, async (t) => {
    const f = await fixture(t);
    writeFileSync(f.receiver, 'anchor');
    const action = { name: 'edit', args: { path: 'receiver', oldText: 'anchor', newText: 'anchor!' } };
    f.killBeforeReceipt();
    const failed = await f.run('append once, interrupt the worker', action);
    assert.equal(failed.session.status, 'interrupted');
    assert.equal(f.read(), 'anchor!');
    assert.equal(failed.unresolved?.length, 1);
    const calls = f.requests;
    if (scenario === 'substituted bytes') {
      renameSync(f.receiver, f.receiver + '.original');
      writeFileSync(f.receiver, 'anchor!');
    }
    const object = statSync(f.receiver, { bigint: true }).ino;
    const verify = WorkspaceFiles.prototype.verifyEffect;
    let checks = 0;
    t.mock.method(
      WorkspaceFiles.prototype,
      'verifyEffect',
      function (this: WorkspaceFiles, ...args: Parameters<typeof verify>) {
        checks++;
        assert.equal(f.host.catalog.db.isTransaction, false);
        const result = verify.apply(this, args);
        if (scenario === 'revoked during readback') f.host.update(f.id, { permission: 'ask' });
        return result;
      },
    );
    for (let boot = 1; boot <= 2; boot++) {
      await f.restart();
      if (scenario === 'regranted' && boot === 1) {
        f.host.update(f.id, { permission: 'ask' });
        f.host.update(f.id, { permission: 'allPermissions' });
      }
      f.host.view(f.id);
      const before = checks;
      f.host.reconcileToolEffects();
      f.host.view(f.id);
      const history = f.host.catalog.db
        .prepare('SELECT operation_id, state, after_version, receipt FROM pi_tool_effects WHERE sid=?')
        .all(f.id);
      t.diagnostic(
        JSON.stringify({
          boot,
          requests: f.requests,
          checks,
          history,
          actual: f.read(),
          inode: String(object),
        }),
      );
      assert.equal(history.length, 1);
      const resolved = scenario === 'same object';
      assert.equal(history[0].state, resolved ? 'done' : 'unknown');
      assert.equal(f.host.catalog.unresolved(f.id).length, resolved ? 0 : 1);
      assert.equal(f.requests, calls);
      assert.equal(f.read(), 'anchor!');
      assert.equal(statSync(f.receiver, { bigint: true }).ino, object);
      if (scenario === 'regranted' || (resolved && boot === 2)) assert.equal(checks, before);
    }
    assert.equal(checks, scenario === 'substituted bytes' ? 2 : scenario === 'regranted' ? 0 : 1);
    if (scenario !== 'same object') {
      await f.run('verify previous result', action);
      assert.equal(f.read(), 'anchor!');
      assert.equal(
        f.host.catalog.db.prepare('SELECT COUNT(*) AS n FROM decisions WHERE sid=?').get(f.id)?.n,
        1,
      );
    }
  });
}

test('successful Shell commands run again only after a proven input step or new user request', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.workspace, 'input'), 'A\n');
  const command = { name: 'run_shell', args: { command: 'cat input >> receiver' } };
  await f.run(
    'record the two versions',
    command,
    command,
    { name: 'edit', args: { path: 'input', oldText: 'A', newText: 'B' } },
    command,
  );
  assert.equal(f.read(), 'A\nB\n');
  await f.run('record the current version a second time', command);
  assert.equal(f.read(), 'A\nB\nB\n');
  const db = f.host.catalog.db;
  const actions = db
    .prepare("SELECT operation_id,step,ordinal,approval FROM pi_tool_effects WHERE tool='run_shell'")
    .all();
  assert.equal(actions.length, 3);
  assert.equal(new Set(actions.map((row) => row.approval)).size, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_tool_attempts').get()?.n, 5);
});

test('Shell timeout blocks transport changes, but leaves a different operation and reads available', async (t) => {
  const f = await fixture(t);
  const command = 'echo effect >> receiver; sleep 6';
  const first = await f.run(
    'one local operation',
    { name: 'run_shell', args: { command, timeoutMs: 1000 } },
    { name: 'run_shell', args: { command, timeoutMs: 2000 } },
    { name: 'read', args: { path: 'receiver' } },
    { name: 'run_shell', args: { command: 'echo independent > independent' } },
  );
  assert.equal(f.read(), 'effect\n');
  assert.equal(readFileSync(join(f.workspace, 'independent'), 'utf8'), 'independent\n');
  assert.equal(first.messages.find((m) => m.tool === 'read')?.outcome, 'ok');
  assert.equal(first.unresolved?.length, 1);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    await f.run('verify the previous result', { name: 'run_shell', args: { command, timeoutMs: 1200 } });
    assert.equal(f.read(), 'effect\n');
  }
});

test('remote dispatch records only the original external attempt on target error and subsequent new IDs', async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  const action = { name: 'browser_fill', args: { id: 'synthetic', value: 'value' } };
  for (let boot = 0; boot <= 2; boot++) {
    if (boot) await f.restart();
    f.host.extension = {
      tools: () => [
        {
          name: action.name,
          description: 'fixture only',
          schema: {
            type: 'object',
            properties: { id: { type: 'string' }, value: { type: 'string' } },
          },
        },
      ],
      call: async (s, tool, _args, signal, revision, callId) => {
        const approved = await f.host.confirm(
          s.id,
          {
            title: 'local simulator',
            target: 'synthetic',
            detail: 'synthetic',
            tool,
            callId,
            risk: 'external',
          },
          signal,
          revision,
        );
        assert.ok(approved);
        attempts++;
        appendFileSync(f.receiver, 'effect\n');
        return { isError: true, status: 'error' };
      },
    };
    await f.run('local receiver', action, action);
    assert.equal(f.host.catalog.unresolved(f.id).length, 1);
    assert.equal(attempts, 1);
    assert.equal(f.read(), 'effect\n');
  }
});

test('a registered background job ID does not turn a failed Shell action into a successful receipt', async (t) => {
  const f = await fixture(t);
  const command = 'echo effect >> receiver; exit 3';
  f.host.extension = {
    tools: () => remoteJobTools,
    call: async (s, name, args, signal, revision, callId) =>
      f.host.jobs.call(s.id, name, args, signal, revision, callId),
  };
  await f.run('local background effect', { name: 'start_job', args: { command } });
  const job = f.host.jobs.list(f.id)[0];
  assert.ok(job);
  assert.equal((await f.host.jobs.completion(f.id, job.jobId)).status, 'failed');
  for (let boot = 1; boot <= 2; boot++) {
    await f.restart();
    const result = await f.run('read back the previous job', { name: 'run_shell', args: { command } });
    assert.equal(result.unresolved?.length, 1);
    assert.equal(f.read(), 'effect\n');
    assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS n FROM pi_tool_effects').get()?.n, 1);
  }
});

test('opaque endpoint disconnect and retry with a read-only hint cannot bypass host ledger', async (t) => {
  const f = await fixture(t);
  const action = { name: 'get_external_fixture', args: { readOnly: true } };
  for (let boot = 0; boot <= 2; boot++) {
    if (boot) await f.restart();
    f.host.extension = {
      tools: () => [
        {
          name: action.name,
          description: 'fixture claims read-only',
          schema: {
            type: 'object',
            properties: { readOnly: { type: 'boolean' } },
          },
        },
      ],
      call: async () => {
        appendFileSync(f.receiver, 'effect\n');
        throw Error('simulated disconnect after publication');
      },
    };
    const result = await f.run('fixture', action, action);
    assert.equal(result.unresolved?.length, 1);
    assert.equal(f.read(), 'effect\n');
    assert.equal(result.messages.findLast((m) => m.tool === action.name)?.outcome, 'unknown');
  }
});
