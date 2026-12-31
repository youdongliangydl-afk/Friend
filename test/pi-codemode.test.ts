import { builtinMode } from '../src/pi/mode-types';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readHistory, readTranscript } from '../src/pi/engine-history';
import type { FromWorker, ToWorker } from '../src/pi/wire';

type Init = Extract<ToWorker, { type: 'init' }>;
type Call = { name: string; args: object };
type Body = {
  model: string;
  messages: { role: string; content?: string }[];
  tools?: { type: string; function: { name: string; parameters: Record<string, unknown> } }[];
};
const apiKey = 'codemode-fixture-only-key';
const outsideMarker = 'OUTSIDE_WORKSPACE_76032';
const rawMarkers = ['UNFILTERED_FILE_A_2917', 'UNFILTERED_FILE_B_4815'];
const codemode = (code: string): Call => ({ name: 'codemode', args: { code } });
const toolNames = (body: Body) => body.tools?.map((tool) => tool.function.name) ?? [];

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'friend-pi-codemode-'));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'a.txt'), `amount=12\nmatch\n${rawMarkers[0]}\n`);
  writeFileSync(join(workspace, 'b.txt'), `amount=30\nmatch\n${rawMarkers[1]}\n`);
  writeFileSync(join(home, 'outside.txt'), outsideMarker);
  symlinkSync(join(home, 'outside.txt'), join(workspace, 'alias.txt'));

  const actions: (string | Call)[] = [];
  const requests: Body[] = [];
  const otherRequests: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      otherRequests.push(req.url ?? '');
      return void res.writeHead(403).end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: Body = JSON.parse(raw);
    requests.push(body);
    const action = actions.shift() ?? 'unexpected fixture request';
    const frame = (delta: object, finish_reason: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'codemode-' + requests.length,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (typeof action === 'string') {
      frame({ role: 'assistant', content: action });
      frame({}, 'stop');
    } else {
      frame({
        role: 'assistant',
        tool_calls: [
          {
            id: 'call_' + requests.length,
            index: 0,
            type: 'function',
            function: { name: action.name, arguments: JSON.stringify(action.args) },
          },
        ],
      });
      frame({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const config: Init['config'] = {
    model: 'MiniMax-M3.1-Flash-fixture',
    api: 'openai-completions',
    provider: 'minimax',
    apiKey,
    baseUrl: origin + '/v1/chat/completions',
  };
  const workers = new Set<ReturnType<typeof fork>>();
  let nextId = 0;
  t.after(async () => {
    await Promise.all(
      [...workers].map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }),
    );
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(home, { recursive: true, force: true });
  });

  function start(options: Partial<Init> = {}) {
    const dataDir = options.dataDir ?? join(home, 'session-' + ++nextId);
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: { HOME: home, TMPDIR: home, PATH: process.env.PATH },
    });
    workers.add(child);
    child.on('exit', () => workers.delete(child));
    const events: FromWorker[] = [];
    child.on('message', (event: FromWorker) => events.push(event));
    const send = (cmd: ToWorker) => child.send(cmd);
    send({
      type: 'init',
      id: 'fixture',
      workspace,
      dataDir,
      kind: 'chat',
      config,
      web: { provider: 'duckduckgo' },
      ...options,
    });
    let cursor = 0;
    async function wait<K extends FromWorker['type']>(type: K) {
      const signal = AbortSignal.timeout(20_000);
      for (;;) {
        while (cursor < events.length) {
          const event = events[cursor++];
          if (event.type === 'fatal') throw new Error(event.error);
          if (event.type === type) return event as Extract<FromWorker, { type: K }>;
        }
        assert.equal(child.exitCode, null, 'worker exited before ' + type);
        await once(child, 'message', { signal });
      }
    }
    const prompt = (text: string, noTerminal = false) =>
      send({ type: 'send', id: text.slice(0, 50), text, mode: 'steer', noTerminal });
    const close = async () => {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      send({ type: 'close' });
      await exit;
    };
    return { dataDir, events, send, wait, prompt, close };
  }
  return { home, workspace, origin, config, start, actions, requests, otherRequests };
}

function scriptOutput(text: string) {
  assert.match(text, /^Script completed\nWall time /);
  return JSON.parse(text.split('\nOutput:\n')[1]);
}

test('native Pi codemode computes and filters actual workspace tools with JSON function arguments and nested call evidence', async (t) => {
  const { start, actions, workspace, requests } = await fixture(t);
  const worker = start({ agentMode: builtinMode('ptc') });
  const ready = await worker.wait('ready');
  assert.ok(ready.tools.includes('codemode'));
  for (const ordinary of ['read', 'list', 'grep', 'write', 'edit', 'run_shell'])
    assert.ok(ready.tools.includes(ordinary));
  actions.push(
    codemode(`
    const filenames = JSON.parse(await tools.list({})).entries.map(entry => entry.path);
    const records = await Promise.allSettled(filenames.map(path => tools.read({ path })));
    const amounts = records.filter(record => record.status === 'fulfilled')
      .map(record => Number(JSON.parse(record.value).content.match(/amount=(\\d+)/)[1]));
    const matches = JSON.parse(await tools.grep({query: 'match'})).matches;
    return {
      callable: ALL_TOOLS.map(tool => tool.name).sort(),
      files: filenames.sort(), total: amounts.reduce((a, b) => a + b, 0), matches: matches.length
    };
  `),
    'computed total 42',
  );
  worker.prompt('calculate just the total and matching rows');
  assert.equal((await worker.wait('settled')).error, undefined);
  assert.equal(requests.length, 2, 'batch runs inside one tool round trip');
  const declaration = requests[0].tools?.find((tool) => tool.function.name === 'codemode');
  assert.equal(declaration?.type, 'function');
  assert.equal(
    (declaration.function.parameters.properties as { code: { type: string } }).code.type,
    'string',
  );
  assert.deepEqual(declaration.function.parameters.required, ['code']);

  const history = readHistory(ready.file, worker.dataDir, workspace, ready.piSessionId);
  const result = history.find((message) => message.tool === 'codemode');
  assert.ok(result && !result.error);
  assert.deepEqual(scriptOutput(result.text), {
    callable: ['grep', 'list', 'read'],
    files: ['a.txt', 'b.txt'],
    total: 42,
    matches: 2,
  });
  const resumed = readTranscript(ready.file, worker.dataDir, workspace, ready.piSessionId).branch;
  const native = resumed.find(
    (entry) =>
      entry.type === 'message' &&
      entry.message.role === 'toolResult' &&
      entry.message.toolName === 'codemode',
  );
  assert.ok(native?.type === 'message' && native.message.role === 'toolResult');
  const nested = native.message.nestedCalls;
  assert.ok(nested?.complete);
  assert.deepEqual(nested.calls.map((call) => call.name).sort(), ['grep', 'list', 'read', 'read']);
  assert.ok(nested.calls.every((call) => call.status === 'ok' && call.arguments));
  assert.ok(nested.calls.every((call) => call.id.startsWith(result.callId + '/')));
  const live = worker.events.filter((event) => event.type === 'message' && event.message.role === 'tool');
  assert.equal(live.length, 2, 'one parent running row and one persisted result');
  assert.ok(live.every((event) => event.type === 'message' && event.message.tool === 'codemode'));
  const modelInput = JSON.stringify(requests[1].messages);
  assert.match(modelInput, /"total\\":42/);
  for (const marker of rawMarkers) assert.ok(!modelInput.includes(marker));
  assert.ok(!worker.events.some((event) => event.type === 'request' || event.type === 'remote'));
});

test('programs cannot reach commands, approvals, models, external tools or files outside the workspace; ordinary write receipts and switching still work', async (t) => {
  const { start, actions, workspace, home, origin, config, requests, otherRequests } = await fixture(t);
  const worker = start({
    agentMode: builtinMode('ptc'),
    advisor: {
      config: { ...config, model: 'advisor-fixture' },
      mode: 'demand',
      interval: 1,
      timeoutSeconds: 5,
    },
    mcpServers: [
      {
        name: 'fixture',
        source: 'global',
        exposure: 'direct',
        transport: { type: 'http', url: origin + '/mcp' },
      },
    ],
    remote: [{ name: 'spawn_agent', description: 'Delegate fixture work', schema: { type: 'object' } }],
  });
  const ready = await worker.wait('ready');
  const forbidden: [string, object][] = [
    ['write', { path: 'bypass.txt', content: 'must never be published' }],
    ['edit', { path: 'a.txt', oldText: 'amount=12', newText: 'amount=900' }],
    ['run_shell', { command: 'touch bypass.txt' }],
    ['run_tests', {}],
    ['ask_user', { question: 'Can the script ask?' }],
    ['confirm_plan', {}],
    ['web_search', {}],
    ['academic_search', {}],
    ['fetch_url', { url: origin + '/network' }],
    ['tool_search', { query: '*' }],
    ['mcp_call', { server: 'fixture', tool: 'command', arguments: {} }],
    ['consult_advisor', { question: 'secret?' }],
    ['spawn_agent', {}],
    ['show_chart', {}],
    ['codemode', { code: 'return 999;' }],
  ];
  for (const [name] of forbidden) assert.ok(ready.tools.includes(name), name + ' must stay a normal tool');
  actions.push(
    codemode(`
    const forbidden = ${JSON.stringify([...forbidden, ['Write', {}], ['registerTool', {}]])};
    const attempts = await Promise.allSettled(forbidden.map(async ([name, args]) => tools[name](args)));
    const paths = ${JSON.stringify(['../outside.txt', join(home, 'outside.txt'), 'alias.txt'])};
    const escaped = await Promise.allSettled(paths.map(async path => tools.read({ path })));
    const listEscape = await Promise.allSettled([tools.list({path:'..'}), tools.grep({query:'outside',path:'..'})]);
    return { callable:ALL_TOOLS.map(tool => tool.name).sort(),
      denied:attempts.every(result => result.status === 'rejected'),
      outside: [...escaped, ...listEscape].every(result => result.status === 'rejected'),
      globals:[typeof process, typeof require, typeof fs, typeof fetch, typeof models, typeof setTimeout] };
  `),
    { name: 'run_shell', args: { command: 'touch bypass.txt' } },
    'scoped completed',
  );
  worker.prompt('restricted tool round', true);
  assert.ok(!(await worker.wait('tools')).tools.includes('run_shell'));
  assert.equal((await worker.wait('settled')).error, undefined);
  const history = () => readHistory(ready.file, worker.dataDir, workspace, ready.piSessionId);
  const result = history().find((message) => message.tool === 'codemode');
  assert.ok(result && !result.error);
  assert.deepEqual(scriptOutput(result.text), {
    callable: ['grep', 'list', 'read'],
    denied: true,
    outside: true,
    globals: Array(6).fill('undefined'),
  });
  assert.ok(history().some((message) => message.tool === 'run_shell' && message.error));
  assert.equal(existsSync(join(workspace, 'bypass.txt')), false);
  assert.match(readFileSync(join(workspace, 'a.txt'), 'utf8'), /amount=12/);
  assert.ok(!worker.events.some((event) => ['request', 'remote', 'advisor'].includes(event.type)));
  assert.equal(otherRequests.length, 0);
  assert.ok(
    requests.every((body) => !toolNames(body).includes('run_shell') && toolNames(body).includes('codemode')),
  );

  worker.send({ type: 'advisorOff' });
  const disabled = (await worker.wait('tools')).tools;
  assert.ok(disabled.includes('codemode') && !disabled.includes('consult_advisor'));
  worker.send({ type: 'model', id: 'change', config: { ...config, model: 'replacement-fixture' } });
  assert.equal((await worker.wait('ack')).status, 'sent');
  actions.push(
    codemode('return 6 * 7;'),
    { name: 'write', args: { path: 'approved.txt', content: 'reviewed content' } },
    'done',
  );
  worker.prompt('ordinary permission flow after changing model');
  const request = (await worker.wait('request')).request;
  assert.equal(request.tool, 'write');
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  worker.send({ type: 'answer', id: request.id, value: true, confirmedBy: 'user' });
  assert.equal((await worker.wait('settled')).error, undefined);
  const write = history().find((message) => message.tool === 'write');
  assert.ok(write && write.applied && !write.error);
  assert.equal(readFileSync(join(workspace, 'approved.txt'), 'utf8'), 'reviewed content');
  assert.equal(
    history()
      .findLast((message) => message.tool === 'codemode')
      ?.text.split('\nOutput:\n')[1],
    '42',
  );
  assert.equal(requests.at(-1)?.model, 'replacement-fixture');
  assert.ok(
    toolNames(requests.at(-1)!).includes('codemode') && toolNames(requests.at(-1)!).includes('run_shell'),
  );
  assert.ok(!toolNames(requests.at(-1)!).includes('consult_advisor'));
  assert.doesNotMatch(
    readFileSync(ready.file, 'utf8') + JSON.stringify(worker.events),
    new RegExp(apiKey + '|' + outsideMarker),
  );
});

test('unconfigured, assistant, task, goal, plan and workspaces containing session data cannot execute fabricated codemode calls', async (t) => {
  const { start, actions, requests, home, workspace } = await fixture(t);
  const cases: Partial<Init>[] = [
    {},
    { kind: 'assistant', agentMode: builtinMode('ptc') },
    { kind: 'task', agentMode: builtinMode('ptc') },
    { workMode: 'plan', agentMode: builtinMode('ptc') },
    { workMode: 'goal', agentMode: builtinMode('ptc') },
    { workspace: home, agentMode: builtinMode('ptc') },
  ];
  for (const item of cases) {
    const worker = start(item);
    const ready = await worker.wait('ready');
    assert.ok(!ready.tools.includes('codemode'));
    const before = requests.length;
    actions.push(codemode('return "FABRICATED_PROGRAM_EXECUTED";'), 'done');
    worker.prompt('forged tool call must not execute');
    assert.equal((await worker.wait('settled')).error, undefined);
    assert.ok(requests.slice(before).every((body) => !toolNames(body).includes('codemode')));
    const result = readHistory(ready.file, worker.dataDir, item.workspace ?? workspace).find(
      (message) => message.tool === 'codemode',
    );
    assert.ok(result?.error && !result.text.includes('FABRICATED_PROGRAM_EXECUTED'));
    assert.ok(!worker.events.some((event) => event.type === 'request' || event.type === 'remote'));
    await worker.close();
  }
});

test('native compaction and reopening preserve the actual transcript while mode changes enable or withdraw codemode', async (t) => {
  const { start, actions, requests, workspace, config } = await fixture(t);
  // Keep the long turns intact, but leave enough room for Pi's tool definitions.
  // A 16K window already auto-compacts before this test's explicit request.
  const initial = start({ config: { ...config, contextWindow: 24576, maxOutputTokens: 1024 } });
  const ready = await initial.wait('ready');
  assert.ok(!ready.tools.includes('codemode'));
  actions.push('first reply', 'recent reply', 'native summary fixture');
  for (const marker of ['first', 'recent']) {
    initial.prompt(marker + ' long'.repeat(4200));
    assert.equal((await initial.wait('settled')).error, undefined);
  }
  assert.equal(requests.length, 2, 'both user turns must precede manual compaction');
  initial.send({ type: 'compact' });
  const compacted = await initial.wait('compacted');
  assert.equal(compacted.error, undefined);
  assert.match(compacted.summary!, /native summary fixture/);
  assert.deepEqual(toolNames(requests.at(-1)!), []);
  const original = readHistory(ready.file, initial.dataDir, workspace, ready.piSessionId);
  assert.equal(original.filter((message) => message.role === 'user').length, 2);
  await initial.close();

  const resume = { file: ready.file, piSessionId: ready.piSessionId, dataDir: initial.dataDir };
  const enabled = start({ ...resume, agentMode: builtinMode('ptc') });
  const enabledReady = await enabled.wait('ready');
  assert.deepEqual(enabledReady.messages, JSON.parse(JSON.stringify(original)));
  assert.ok(enabledReady.tools.includes('codemode'));
  actions.push(codemode('store("native-state", 42); return 42;'), 'native program completed');
  enabled.prompt('continue after compaction');
  assert.equal((await enabled.wait('settled')).error, undefined);
  const complete = readHistory(ready.file, initial.dataDir, workspace, ready.piSessionId);
  assert.equal(complete.findLast((message) => message.tool === 'codemode')?.error, false);
  await enabled.close();

  const disabled = start({ ...resume, agentMode: builtinMode('standard') });
  const disabledReady = await disabled.wait('ready');
  assert.deepEqual(disabledReady.messages, JSON.parse(JSON.stringify(complete)));
  assert.ok(!disabledReady.tools.includes('codemode'));
  actions.push(codemode('return load("native-state");'), 'withdrawn');
  disabled.prompt('codemode must remain withdrawn');
  assert.equal((await disabled.wait('settled')).error, undefined);
  assert.ok(
    readHistory(ready.file, initial.dataDir, workspace).findLast((m) => m.tool === 'codemode')?.error,
  );
});

test('bounded native script errors are visible and the next script remains usable', async (t) => {
  const { start, actions, workspace } = await fixture(t);
  const worker = start({ agentMode: builtinMode('ptc') });
  const ready = await worker.wait('ready');
  actions.push(codemode('// @options: {"timeout_ms": 500}\nwhile (true) {}'), 'timed out');
  worker.prompt('run a bounded script');
  assert.equal((await worker.wait('settled')).error, undefined);
  const history = () => readHistory(ready.file, worker.dataDir, workspace);
  const failed = history().findLast((message) => message.tool === 'codemode');
  assert.ok(failed?.error);
  assert.match(failed.text, /Script failed|timed out/i);
  actions.push(codemode('return [1, 2, 3].map(x => x * x);'), 'recovered');
  worker.prompt('recover after timeout');
  assert.equal((await worker.wait('settled')).error, undefined);
  const success = history().findLast((message) => message.tool === 'codemode');
  assert.ok(success && !success.error);
  assert.deepEqual(scriptOutput(success.text), [1, 4, 9]);
});

test('restricted preset stays scoped after model replacement, instruction reload and dynamic turn scope even with extra plugin inputs', async (t) => {
  const { start, config, actions, requests, workspace, origin, otherRequests } = await fixture(t);
  writeFileSync(join(workspace, 'AGENTS.md'), 'PRIVATE_MODE_PROJECT_RULE');
  const worker = start({
    agentMode: {
      ...builtinMode('standard')!,
      id: 'web-only',
      tools: ['web_search', 'academic_search', 'fetch_url'],
    },
    generativeUI: true,
    advisor: { config, mode: 'demand', interval: 1, timeoutSeconds: 5 },
    skills: [
      {
        name: 'extra',
        description: 'extra',
        scope: 'global',
        enabled: true,
        sha256: 'a'.repeat(64),
        instructions: 'PRIVATE_MODE_SKILL',
      },
    ],
    mcpServers: [
      {
        name: 'fixture',
        source: 'global',
        exposure: 'direct',
        transport: { type: 'http', url: origin + '/mcp' },
      },
    ],
    remote: ['spawn_agent', 'start_job', 'browser_open', 'define_mode', 'remember', 'read', 'codemode'].map(
      (name) => ({ name, description: 'mock remote', schema: { type: 'object' } }),
    ),
  });
  const expected = ['academic_search', 'fetch_url', 'web_search'];
  assert.deepEqual((await worker.wait('ready')).tools.sort(), expected);
  worker.send({ type: 'model', id: 'replacement', config: { ...config, model: 'replacement' } });
  assert.equal((await worker.wait('ack')).status, 'sent');
  worker.send({ type: 'reloadInstructions', id: 'reload' });
  assert.equal((await worker.wait('ack')).status, 'sent');
  for (const flag of [true, false]) {
    actions.push({ name: 'read_skill', args: { skillName: 'extra' } }, 'done');
    worker.prompt('follow-up ' + flag, flag);
    assert.equal((await worker.wait('settled')).error, undefined);
  }
  for (const request of requests) {
    assert.deepEqual(toolNames(request).sort(), expected);
    assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_MODE_/);
  }
  assert.deepEqual(otherRequests, []);
  assert.ok(!worker.events.some((event) => event.type === 'remote' || event.type === 'request'));
});

test('a custom PTC mode exposes only the selected native reads inside Pi and cannot enable remote scripts', async (t) => {
  const { start, actions, requests, workspace } = await fixture(t);
  const worker = start({
    agentMode: {
      id: 'list-only',
      name: '列目录',
      description: 'list',
      prompt: 'list',
      version: 1,
      base: 'ptc',
      tools: ['codemode', 'list'],
    },
    remote: [{ name: 'remember', description: 'mock remote', schema: { type: 'object' } }],
  });
  const ready = await worker.wait('ready');
  assert.deepEqual(ready.tools.sort(), ['codemode', 'list']);
  actions.push(
    codemode(
      'return { names:ALL_TOOLS.map(t => t.name), entries: JSON.parse(await tools.list({})).entries.length }',
    ),
    'done',
  );
  worker.prompt('exercise custom PTC');
  assert.equal((await worker.wait('settled')).error, undefined);
  const result = readHistory(ready.file, worker.dataDir, workspace).find((m) => m.tool === 'codemode')!;
  assert.equal(result.error, false, result.text);
  const output = scriptOutput(result.text);
  assert.deepEqual(output.names, ['list']);
  assert.ok(output.entries > 0);
  for (const request of requests) assert.deepEqual(toolNames(request).sort(), ['codemode', 'list']);
});

test('a managed PTC worker withdraws sandbox access for a restricted run, then restores it on the next request', async (t) => {
  const { start, actions, requests } = await fixture(t);
  const worker = start({ kind: 'task', agentMode: builtinMode('ptc'), allowTaskBatch: true });
  assert.ok((await worker.wait('ready')).tools.includes('codemode'));
  actions.push('only direct reads');
  worker.prompt('no terminal or scripts', true);
  assert.ok(!(await worker.wait('tools')).tools.includes('codemode'));
  assert.equal((await worker.wait('settled')).error, undefined);
  assert.ok(!toolNames(requests.at(-1)!).includes('codemode'));
  actions.push('normal work');
  worker.prompt('use the selected mode');
  assert.ok((await worker.wait('tools')).tools.includes('codemode'));
  assert.equal((await worker.wait('settled')).error, undefined);
  assert.ok(toolNames(requests.at(-1)!).includes('codemode'));
});
