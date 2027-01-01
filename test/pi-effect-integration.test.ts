import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
type Reply = Action | Action[];
type ModelRequest = {
  results: { id: string; content: unknown }[];
  replies: { id: string; name: string }[];
  deliveryReview: boolean;
};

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
  let actions: Reply[] = [];
  const modelRequests: ModelRequest[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body) as {
      messages: { role: string; content?: unknown; tool_call_id?: string }[];
    };
    const deliveryReview = messages.some(({ role, content }) =>
      role === 'system' && typeof content === 'string' && content.includes('你是 Friend 的交付检查员。'));
    const action = deliveryReview ? undefined : actions.shift();
    const calls = (Array.isArray(action) ? action : action ? [action] : []).map((call, index) => ({
      ...call,
      id: call.callId ?? 'call_' + (modelRequests.length + 1) + (index ? '_' + index : ''),
    }));
    modelRequests.push({
      results: messages.flatMap(({ role, tool_call_id, content }) =>
        role === 'tool' && tool_call_id ? [{ id: tool_call_id, content }] : []),
      replies: calls.map(({ id, name }) => ({ id, name })),
      deliveryReview,
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = calls.length
      ? {
          role: 'assistant',
          tool_calls: calls.map(({ name, args, id }, index) => ({
            index,
            id,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          })),
        }
      : {
          role: 'assistant',
          content: deliveryReview ? '{"requirements":[],"status":"unknown"}' : 'fixture end',
        };
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' },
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
    api: 'openai-completions' as const,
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
    modelRequests,
    get requests() {
      return modelRequests.length;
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
                requests: modelRequests.length,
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
    async run(input: string, ...steps: Reply[]) {
      actions = [...steps];
      const requestId = host.send({ type: 'send', id, text: input });
      for (let i = 0; i < 1000; i++) {
        const s = host.catalog.get(id);
        if (!['starting', 'running', 'waiting'].includes(s.status)) {
          const view = host.view(id);
          const tools = view.messages.filter((m) => m.role === 'tool').slice(-steps.flat().length);
          t.diagnostic(
            JSON.stringify({
              boot,
              input,
              requestId,
              requests: modelRequests.length,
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

function editEffects(f: Awaited<ReturnType<typeof fixture>>) {
  return f.host.catalog.db.prepare(`
    SELECT e.operation_id, e.intent, e.target, e.origin, e.state, e.approval,
           e.proof, e.after_version, e.receipt, e.reported, d.approved, d.actor
    FROM pi_tool_effects e LEFT JOIN decisions d ON d.sid=e.sid AND d.id=e.approval
    WHERE e.sid=? AND e.tool='edit' ORDER BY e.ordinal
  `).all(f.id);
}

function assertEditReceipt(row: ReturnType<typeof editEffects>[number], before: string, after: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(row.state, 'done');
  assert.match(String(row.receipt), /^[0-9a-f]{64}$/);
  assert.ok(row.after_version);
  const proof = JSON.parse(String(row.proof));
  assert.equal(proof.path, 'receiver');
  assert.equal(proof.beforeHash, digest(before));
  assert.equal(proof.afterHash, digest(after));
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

test('one model reply with independent Work edits requires one decision and receipt per operation', async (t) => {
  const f = await fixture(t);
  await f.host.agentMode({ type: 'agentMode', op: 'switch', mode: 'standard', id: f.id });
  await f.host.update(f.id, { permission: 'ask', workMode: 'normal' });
  const session = f.host.catalog.get(f.id);
  assert.equal(session.kind, 'chat');
  assert.equal(session.agentMode, 'standard');
  assert.equal(session.workMode, 'normal');

  const initial = 'alpha=0\nbeta=0\ngamma=0\ndelta=0\nnote=original\n';
  const afterAlpha = initial.replace('alpha=0', 'alpha=1');
  const afterGamma = afterAlpha.replace('gamma=0', 'gamma=1');
  const externallyChanged = afterGamma.replace('note=original', 'note=manual');
  writeFileSync(f.receiver, initial);

  const cases = [
    { key: 'alpha', before: initial, approve: true, outcome: 'ok' },
    { key: 'beta', before: afterAlpha, approve: false, outcome: 'rejected' },
    { key: 'gamma', before: afterAlpha, approve: true, outcome: 'ok' },
    { key: 'delta', before: afterGamma, approve: true, outcome: 'conflict' },
  ] as const;
  const edits = cases.map(({ key }) => ({
    name: 'edit',
    callId: 'edit_' + key,
    args: { path: 'receiver', oldText: key + '=0', newText: key + '=1' },
  }));
  const running = f.run('independently update four settings in one file', edits);
  const approvals: string[] = [];
  for (const { key, before, approve } of cases) {
    for (let i = 0; i < 300 && !f.host.pending(f.id).length; i++) await delay(20);
    const pending = f.host.pending(f.id);
    assert.equal(pending.length, 1);
    const [request] = pending;
    assert.equal(request.kind, 'approval');
    assert.equal(request.tool, 'edit');
    assert.equal(request.callId, 'edit_' + key);
    assert.equal(request.target, f.receiver);
    assert.equal(request.before, before);
    assert.equal(request.after, before.replace(key + '=0', key + '=1'));
    assert.equal(f.read(), before);
    assert.ok(!f.modelRequests.some(({ results }) => results.some(({ id }) => id.startsWith('edit_'))));

    const prior = approvals.at(-1);
    if (prior) assert.throws(() => f.host.answer(f.id, prior, true), /已处理或已失效/);
    assert.equal(f.host.pending(f.id)[0]?.id, request.id);
    assert.equal(f.read(), before);

    if (key === 'delta') writeFileSync(f.receiver, externallyChanged);
    t.diagnostic(JSON.stringify({ call: request.callId, approval: request.id, approve, before, actual: f.read() }));
    approvals.push(request.id);
    f.host.answer(f.id, request.id, approve);
  }

  const first = await running;
  const toolOutcomes = (view: typeof first) => view.messages
    .filter((m) => m.tool === 'edit')
    .map((m) => [m.callId, m.outcome]);
  const expectedOutcomes = cases.map(({ key, outcome }) => ['edit_' + key, outcome]);
  const ledger = editEffects(f);
  t.diagnostic(JSON.stringify({ requests: f.modelRequests, outcomes: toolOutcomes(first), ledger, actual: f.read() }));
  assert.equal(first.session.status, 'idle');
  assert.deepEqual(toolOutcomes(first), expectedOutcomes);
  const continuation = f.modelRequests.findIndex(({ results }) => results.some(({ id }) => id === 'edit_alpha'));
  assert.ok(continuation >= 0);
  assert.deepEqual(f.modelRequests[continuation].results.map(({ id }) => id), edits.map(({ callId }) => callId));
  assert.ok(f.modelRequests.slice(continuation + 1).some(({ deliveryReview }) => deliveryReview));
  assert.equal(f.read(), externallyChanged);
  assert.equal(ledger.length, cases.length);
  assert.equal(new Set(ledger.map((row) => row.operation_id)).size, cases.length);
  assert.equal(new Set(ledger.map((row) => row.intent)).size, 1);
  assert.equal(new Set(ledger.map((row) => row.target)).size, 1);
  assert.deepEqual(ledger.map((row) => row.approval), approvals);
  assert.deepEqual(ledger.map((row) => [row.origin, row.actor, row.approved, row.state]), cases.map(
    ({ key, approve, outcome }) => ['edit_' + key, 'user', Number(approve), outcome === 'ok' ? 'done' : 'declined'],
  ));
  const [alpha, beta, gamma, stale] = ledger;
  for (const [row, before, after] of [[alpha, initial, afterAlpha], [gamma, afterAlpha, afterGamma]] as const) {
    assertEditReceipt(row, before, after);
  }
  assert.notEqual(alpha.receipt, gamma.receipt);
  assert.equal(beta.receipt, null);
  assert.equal(stale.reported, 'conflict');
  assert.match(String(stale.receipt), /^[0-9a-f]{64}$/);
  for (const row of [beta, stale]) {
    assert.equal(row.proof, null);
    assert.equal(row.after_version, null);
  }

  const inode = statSync(f.receiver, { bigint: true }).ino;
  const requestsBeforeRestart = f.requests;
  await f.restart();
  const reopened = f.host.view(f.id);
  f.host.reconcileToolEffects();
  t.diagnostic(JSON.stringify({ boot: 1, requests: f.requests, pending: reopened.pending.length,
    unresolved: f.host.catalog.unresolved(f.id), actual: f.read(), inode: String(inode) }));
  assert.equal(reopened.pending.length, 0);
  assert.deepEqual(toolOutcomes(reopened), expectedOutcomes);
  assert.equal(f.host.catalog.unresolved(f.id).length, 0);
  assert.deepEqual(editEffects(f), ledger);
  assert.equal(f.requests, requestsBeforeRestart);
  assert.equal(f.read(), externallyChanged);
  assert.equal(statSync(f.receiver, { bigint: true }).ino, inode);
});

for (const mode of ['standard', 'ptc'] as const) {
  for (const scenario of ['approved', 'second rejected', 'second stale'] as const) {
    test(`one Work edit array in ${mode}: ${scenario}`, async (t) => {
      const f = await fixture(t);
      await f.host.agentMode({ type: 'agentMode', op: 'switch', mode, id: f.id });
      await f.host.update(f.id, { permission: 'ask', workMode: 'normal' });
      const session = f.host.catalog.get(f.id);
      assert.equal(session.kind, 'chat');
      assert.equal(session.agentMode, mode);
      assert.equal(session.workMode, 'normal');
      assert.equal(session.permission, 'ask');

      const initial = 'alpha=0\nbeta=0\ngamma=0\nnote=original\n';
      const edits = ['alpha', 'beta', 'gamma'].map((key) => ({ oldText: key + '=0', newText: key + '=1' }));
      const versions = edits.reduce((all, { oldText, newText }) =>
        [...all, all.at(-1)!.replace(oldText, newText)], [initial]);
      const read = { name: 'read', callId: 'array_read', args: { path: 'receiver' } };
      const edit = { name: 'edit', callId: 'array_edit', args: { path: 'receiver', edits } };
      const callIds = [edit.callId, edit.callId + '_e2', edit.callId + '_e3'];
      const attempted = scenario === 'approved' ? edits.length : 2;
      const expectedOutcomes = scenario === 'approved' ? ['ok', 'ok', 'ok'] :
        ['ok', scenario === 'second rejected' ? 'rejected' : 'conflict', 'conflict'];
      const external = versions[1].replace('note=original', 'note=manual');
      const expectedFile = scenario === 'approved' ? versions[3] :
        scenario === 'second stale' ? external : versions[1];

      writeFileSync(f.receiver, initial);
      const requestedApprovals: { id: string; callId?: string }[] = [];
      f.host.extension.event = (s, type, detail) => {
        if (s.id === f.id && type === 'request' && detail && 'kind' in detail && detail.kind === 'approval') {
          requestedApprovals.push({ id: detail.id, callId: detail.callId });
        }
      };
      const running = f.run('Read the settings and update alpha, beta, and gamma in receiver.', read, edit);
      const decisions: { id: string; approve: boolean }[] = [];
      for (let i = 0; i < attempted; i++) {
        for (let wait = 0; wait < 300 && !f.host.pending(f.id).length; wait++) {
          if (['idle', 'error', 'interrupted'].includes(f.host.catalog.get(f.id).status)) break;
          await delay(20);
        }
        const pending = f.host.pending(f.id);
        assert.equal(pending.length, 1, 'expected an isolated approval for ' + callIds[i]);
        const [request] = pending;
        assert.equal(request.kind, 'approval');
        assert.equal(request.tool, 'edit');
        assert.equal(request.callId, callIds[i]);
        assert.equal(request.target, f.receiver);
        assert.equal(request.before, versions[i]);
        assert.equal(request.after, versions[i + 1]);
        assert.equal(f.read(), versions[i]);
        assert.ok(!f.modelRequests.some(({ results }) => results.some(({ id }) => callIds.includes(id))));
        const previous = decisions.at(-1);
        if (previous) assert.throws(() => f.host.answer(f.id, previous.id, true), /已处理或已失效/);

        const approve = i !== 1 || scenario !== 'second rejected';
        if (i === 1 && scenario === 'second stale') writeFileSync(f.receiver, external);
        decisions.push({ id: request.id, approve });
        t.diagnostic(JSON.stringify({ callId: request.callId, approval: request.id, approve, actual: f.read() }));
        f.host.answer(f.id, request.id, approve);
      }

      const first = await running;
      const outcomes = (view: typeof first) => view.messages.filter((m) => m.role === 'tool' && m.tool === 'edit')
        .map(({ callId, outcome }) => [callId, outcome]);
      const expected = callIds.map((id, i) => [id, expectedOutcomes[i]]);
      const ledger = editEffects(f);
      t.diagnostic(JSON.stringify({ requests: f.modelRequests, outcomes: outcomes(first), ledger, actual: f.read() }));
      assert.equal(first.session.status, 'idle');
      assert.deepEqual(outcomes(first), expected);
      assert.deepEqual(requestedApprovals, decisions.map(({ id }, i) => ({ id, callId: callIds[i] })));
      assert.equal(f.read(), expectedFile);

      // Assert the wire and durable records in addition to the user-visible result.
      const readRequest = f.modelRequests.findIndex(({ replies }) => replies.some(({ id }) => id === read.callId));
      const editRequest = f.modelRequests.findIndex(({ replies }) => replies.some(({ id }) => id === edit.callId));
      assert.ok(readRequest >= 0 && editRequest > readRequest);
      assert.deepEqual(f.modelRequests[readRequest].replies, [{ id: read.callId, name: 'read' }]);
      assert.deepEqual(f.modelRequests[editRequest].replies, [{ id: edit.callId, name: 'edit' }]);
      assert.deepEqual(f.modelRequests[editRequest].results.map(({ id }) => id), [read.callId]);
      const visibleRead = JSON.parse(String(f.modelRequests[editRequest].results[0].content));
      assert.equal(visibleRead.path, 'receiver');
      assert.equal(visibleRead.content, initial);
      assert.equal(visibleRead.offset, 0);
      assert.notEqual(visibleRead.truncated, true);
      const continuation = f.modelRequests.findIndex(({ results }) => results.some(({ id }) => id === edit.callId));
      assert.ok(continuation > editRequest);
      const results = f.modelRequests[continuation].results;
      if (scenario === 'approved') {
        assert.deepEqual(results.map(({ id }) => id), [read.callId, edit.callId]);
        assert.deepEqual(JSON.parse(String(results[1].content)), {
          status:'applied',path:'receiver',results:callIds.map((callId,i)=>({
            callId,sha256:createHash('sha256').update(versions[i+1]).digest('hex')
          })),
        });
      } else {
        assert.deepEqual(results.map(({ id }) => id), [read.callId, ...callIds]);
        const skipped = first.messages.find((m) => m.role === 'tool' && m.callId === callIds[2]);
        assert.equal(skipped?.error, true, 'the unattempted edit must return an error to Pi');
        assert.ok(skipped.text.trim());
        assert.equal(results.at(-1)?.content, skipped.text, 'the model must see the error for the unattempted edit');
      }
      assert.ok(f.modelRequests.slice(continuation + 1).some(({ deliveryReview }) => deliveryReview));

      assert.deepEqual(ledger.map((row) => [row.origin, row.approval, row.actor, row.approved]),
        decisions.map(({ id, approve }, i) => [callIds[i], id, 'user', Number(approve)]));
      assert.equal(new Set(ledger.map(({ operation_id }) => operation_id)).size, attempted);
      assert.equal(new Set(ledger.map(({ intent }) => intent)).size, 1);
      assert.equal(new Set(ledger.map(({ target }) => target)).size, 1);
      assertEditReceipt(ledger[0], versions[0], versions[1]);
      if (scenario === 'approved') {
        assertEditReceipt(ledger[1], versions[1], versions[2]);
        assertEditReceipt(ledger[2], versions[2], versions[3]);
        assert.equal(new Set(ledger.map(({ receipt }) => receipt)).size, edits.length);
      } else {
        const stopped = ledger[1];
        assert.equal(stopped.state, 'declined');
        assert.equal(stopped.proof, null);
        assert.equal(stopped.after_version, null);
        if (scenario === 'second stale') {
          assert.equal(stopped.reported, 'conflict');
          assert.match(String(stopped.receipt), /^[0-9a-f]{64}$/);
        } else {
          assert.equal(stopped.receipt, null);
        }
      }

      const inode = statSync(f.receiver, { bigint: true }).ino;
      const requestsBeforeRestart = f.requests;
      await f.restart();
      f.host.reconcileToolEffects();
      const reopened = f.host.view(f.id);
      t.diagnostic(JSON.stringify({
        boot: 1, requests: f.requests, pending: reopened.pending.length,
        unresolved: f.host.catalog.unresolved(f.id), actual: f.read(), inode: String(inode),
      }));
      assert.equal(reopened.pending.length, 0);
      assert.deepEqual(outcomes(reopened), expected);
      assert.equal(f.host.catalog.unresolved(f.id).length, 0);
      assert.deepEqual(editEffects(f), ledger);
      assert.equal(f.requests, requestsBeforeRestart);
      assert.equal(f.read(), expectedFile);
      assert.equal(statSync(f.receiver, { bigint: true }).ino, inode);
    });
  }
}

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
