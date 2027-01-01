import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { McpToolDescriptor } from '../src/mcp/types';
import type { Init } from '../src/pi/engine-session';
import type { PiHost } from '../src/pi/host';
import { ShellJobs } from '../src/pi/shell-jobs';
import { captureShellExecution, reviewShell } from '../src/pi/shell-review';
import { ToolFailure } from '../src/pi/tool-execution';
import { createPiTools, type PiApprovalRequest, type PiToolReceipt, type PiToolsOptions } from '../src/pi/tools';

function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-dispatch-fixture-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function tool(options: PiToolsOptions, name: string) {
  const implementation = createPiTools(options).find(item => item.name === name);
  assert.ok(implementation, name);
  return async (args: Record<string, unknown>) => (await implementation.execute(
    'fixture-call', args, undefined, undefined, undefined as never,
  )).details as PiToolReceipt;
}

for (const name of ['run_shell', 'run_tests']) {
  test(`${name} refuses a changed project script without dispatching either version`, async t => {
    const root = workspace(t);
    const command = 'sh ./probe.sh';
    const probe = join(root, 'probe.sh');
    const original = 'printf original > original.txt\n';
    writeFileSync(probe, original);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: command } }));
    const args = name === 'run_tests' ? {} : { command };
    let change = true;
    const call = tool({
      workspace: root,
      authorize: async request => {
        assert.equal(request.detail, command);
        assert.match(request.executionVersion ?? '', /^[a-f0-9]{64}$/);
        if (change) writeFileSync(probe, 'printf swapped > swapped.txt\n');
        return true;
      },
    }, name);
    assert.equal((await call(args)).status, 'conflict');
    assert.equal(existsSync(join(root, 'original.txt')), false);
    assert.equal(existsSync(join(root, 'swapped.txt')), false);

    change = false;
    writeFileSync(probe, original);
    assert.equal((await call(args)).status, 'ok');
    assert.equal(existsSync(join(root, 'original.txt')), true);
    assert.equal(existsSync(join(root, 'swapped.txt')), false);
  });
}

test('managed execution compares copied content in a different directory before dispatch', t => {
  const root = workspace(t);
  const source = join(root, 'source');
  const draft = join(root, 'draft');
  const scratch = join(root, 'scratch');
  for (const location of [source, draft, scratch]) mkdirSync(location);
  for (const location of [source, draft]) {
    mkdirSync(join(location, 'scripts'));
    writeFileSync(join(location, 'probe.sh'), 'printf original\n');
  }
  const command = 'sh ../probe.sh';
  const review = reviewShell(source, command, 'scripts');
  const approval = captureShellExecution(command, source, review, { managed: true });
  const sandbox = { source, draft, scratch };
  assert.equal(approval.verify(sandbox), 'scripts');
  writeFileSync(join(draft, 'probe.sh'), 'printf swapped\n');
  assert.throws(() => approval.verify(sandbox), (error: unknown) =>
    error instanceof ToolFailure && error.status === 'conflict');
});

test('a background shell takes no slot and spawns no process after its script changes', async t => {
  const root = workspace(t);
  const probe = join(root, 'probe.sh');
  const command = 'sh ./probe.sh';
  writeFileSync(probe, 'printf original > original.txt\n');
  const session = { kind: 'chat', status: 'running', workspace: root };
  const jobs = new ShellJobs({
    catalog: { sessions: new Map([['test', session]]), get: () => session },
    extension: {},
    confirm: async (_id: string, approval: PiApprovalRequest) => {
      assert.equal(approval.detail, command);
      assert.match(approval.executionVersion ?? '', /^[a-f0-9]{64}$/);
      writeFileSync(probe, 'printf swapped > swapped.txt\n');
      return true;
    },
  } as unknown as PiHost);
  jobs.bind({ id: 'test', kind: 'chat', workspace: root, web: {} } as Init);
  await assert.rejects(jobs.call('test', 'start_job', { command }, new AbortController().signal, 1),
    (error: unknown) => error instanceof ToolFailure && error.status === 'conflict');
  assert.deepEqual(jobs.list('test'), []);
  assert.equal(existsSync(join(root, 'original.txt')), false);
  assert.equal(existsSync(join(root, 'swapped.txt')), false);
});

const descriptor: McpToolDescriptor = {
  server: 'fixture', tool: 'query', name: 'fixture_query', description: 'Find documents',
  inputSchema: { type: 'object' }, readOnly: true, exposure: 'direct', source: 'global',
};
const read = { server: 'fixture', tool: 'query', arguments: { query: 'document' } };
const remove = {
  server: 'fixture', tool: 'query', arguments: {
    operations: [{ action: 'delete', permanent: true, paths: ['synthetic/previous.csv'] }],
  },
};

test('registered MCP reads need no approval or reservation, but structured permanent removal needs both', async t => {
  let reservations = 0;
  let approvals = 0;
  let allow = false;
  const dispatched: Record<string, unknown>[] = [];
  const options: PiToolsOptions = {
    workspace: workspace(t),
    registeredMcpRead: () => true,
    effect: async () => {
      reservations++;
      return { kind: 'reserved', operationId: 'fixture' };
    },
    authorize: async request => {
      approvals++;
      assert.equal(request.criticalEffectObserved, true);
      assert.deepEqual(JSON.parse(request.detail), remove.arguments);
      assert.match(request.executionVersion ?? '', /^[a-f0-9]{64}$/);
      return allow;
    },
    mcp: {
      tools: async () => [descriptor],
      call: async (_server, _tool, args) => {
        dispatched.push(args);
        return { text: 'fixture', images: 0, isError: false };
      },
    },
  };
  const call = tool(options, 'mcp_call');
  assert.equal((await call(read)).status, 'ok');
  assert.equal(reservations, 0);
  assert.equal(approvals, 0);
  assert.equal((await call(remove)).status, 'rejected');
  assert.equal(reservations, 1);
  assert.equal(approvals, 1);
  const readOnly = tool({ ...options, readOnly: true }, 'mcp_call');
  assert.equal((await readOnly(remove)).status, 'rejected');
  assert.equal(approvals, 1);
  assert.deepEqual(dispatched, [read.arguments]);

  allow = true;
  assert.equal((await call(remove)).status, 'ok');
  assert.equal(approvals, 2);
  assert.deepEqual(dispatched, [read.arguments, remove.arguments]);
});

test('MCP argument or descriptor changes while awaiting approval never dispatch', async t => {
  const root = workspace(t);
  for (const change of ['arguments', 'descriptor', 'reservation']) {
    const input = structuredClone(remove);
    let current = structuredClone(descriptor);
    const call = tool({
      workspace: root,
      registeredMcpRead: () => true,
      effect: async () => {
        if (change === 'reservation') input.arguments.operations[0].paths[0] = 'synthetic/wrong.csv';
        return { kind: 'reserved', operationId: 'fixture' };
      },
      authorize: async () => {
        if (change === 'arguments') input.arguments.operations[0].paths[0] = 'synthetic/wrong.csv';
        if (change === 'descriptor') current = { ...current, description: 'Changed tool' };
        return true;
      },
      mcp: {
        tools: async () => [current],
        call: async () => assert.fail('A changed MCP call must not dispatch'),
      },
    }, 'mcp_call');
    assert.equal((await call(input)).status, 'conflict', change);
  }
});
