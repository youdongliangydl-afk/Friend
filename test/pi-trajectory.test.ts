import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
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
import { TrajectoryReader } from '../src/pi/trajectory';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-trajectory-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(base, 'log_test.jsonl');
  const source = {
    file,
    dataDir: base,
    workspace: base,
    piSessionId: 'test',
    running: [],
    internal: new Set<string>(),
    allowChild: (id: string) => id === 'child',
  };
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'test', cwd: base }) + '\n');
  const reader = new TrajectoryReader();
  let last: string | null = null,
    at = 100;
  function append(id: string, data: object, parentId = last) {
    appendFileSync(
      file,
      JSON.stringify({ id, parentId, timestamp: new Date(at++).toISOString(), ...data }) + '\n',
    );
    last = id;
  }
  function message(id: string, data: object, parentId = last) {
    append(id, { type: 'message', message: { timestamp: at, ...data } }, parentId);
  }
  const trace = () => reader.read(source);
  return { source, trace, message, append, file, reader };
}
const call = (name: string, args: object, id = 'reused') => ({ type: 'toolCall', name, id, arguments: args });
const text = (text: string) => ({ type: 'text', text });
const result = (toolName: string, toolCallId = 'reused') => ({
  role: 'toolResult',
  toolName,
  toolCallId,
  isError: false,
  durationMs: 0,
  content: [text('PRIVATE_RESULT')],
});
const step = (...content: object[]) => ({
  role: 'assistant',
  stopReason: 'toolUse',
  durationMs: 10,
  content,
});

test('projects only the active branch, keeps real calls distinct and never exposes raw message payloads', (t) => {
  const { message, append, trace, source } = fixture(t);
  message('sys', {
    role: 'system',
    content: 'PRIVATE_SYSTEM',
    sections: {
      preamble: 'PRIVATE_PROMPT',
      project_context:
        '<project_instructions path="/PRIVATE_DIR/AGENTS.md">PRIVATE_PROJECT</project_instructions>',
    },
    toolsAdded: [{ name: 'read', description: 'PRIVATE_SCHEMA' }, { name: 'read_skill' }],
  });
  message('u', {
    role: 'user',
    content: [text('helloPRIVATE_ATTACHMENT'), { type: 'image', data: 'PRIVATE_BINARY' }],
    forestMaterials: { length: 5, files: [{ name: 'PRIVATE_FILENAME', start: 5, size: 18 }] },
  });
  message('dead', { role: 'user', content: 'PRIVATE_OTHER_BRANCH' });
  message(
    'first',
    step(
      { type: 'thinking', thinking: 'PRIVATE_REASON', thinkingSignature: 'PRIVATE_SIGNATURE' },
      text('PRIVATE_INTERMEDIATE'),
      call('read_skill', { skillName: 'search', headers: 'PRIVATE_KEY' }),
      call('read', { path: 'report.csv', offset: 12 }, 'read1'),
    ),
    'u',
  );
  message('read1', {
    ...result('read', 'read1'),
    isError: true,
    details: { status: 'rejected', error: 'PRIVATE_ERROR' },
  });
  message('skill', { ...result('read_skill'), details: { skill: { name: 'search' }, bytes: 20 } });
  message('second', step(call('codemode', { code: 'PRIVATE_CODE' })));
  message('ptc', {
    ...result('codemode'),
    durationMs: 42,
    nestedCalls: {
      complete: false,
      calls: [
        {
          id: 'a',
          name: 'grep',
          arguments: { path: 'x', query: 'PRIVATE_SEARCH' },
          status: 'ok',
          durationMs: 12,
        },
        { id: 'b', name: 'read', argumentsBytes: 220, status: 'error', error: 'PRIVATE_NESTED' },
      ],
    },
  });
  message('event', { role: 'user', content: 'PRIVATE_BACKGROUND' });
  source.internal.add('event');
  append('compressed', { type: 'compaction', tokensBefore: 30000, summary: 'PRIVATE_SUMMARY' });
  message('u2', { role: 'user', content: 'Authorization: Bearer PRIVATE_SECRET' });
  message('sys2', { role: 'system', content: '', toolsRemoved: [{ name: 'read_skill' }] });
  message('last', {
    role: 'assistant',
    stopReason: 'stop',
    content: [text('final\nanswer'), { type: 'thinking', thinking: 'PRIVATE_OTHER' }],
  });
  const rows = trace();
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
  assert.equal(rows.find((r) => r.id === 'u')?.text, 'hello');
  assert.match(rows.find((r) => r.label === '项目说明')!.text, /AGENTS.md/);
  assert.deepEqual(
    rows.filter((r) => r.label === '工具范围').map((r) => r.detail),
    ['已声明 2 个工具\nread、read_skill', '已声明 1 个工具\nread'],
  );
  assert.deepEqual(
    rows.filter((r) => r.kind === 'assistant').map((r) => r.turn),
    [1, 1, 2],
  );
  assert.equal(rows.at(-1)?.text, 'final answer');
  assert.equal(rows.at(-1)?.detail, 'final\nanswer');
  assert.ok(rows.every((r) => !/[\n\r]/.test(r.text)));
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  const tools = rows.filter((r) => r.kind === 'tool');
  assert.deepEqual(
    tools.map((r) => r.label),
    ['read_skill', 'read', 'codemode', 'grep', 'read'],
  );
  assert.match(tools[1].text, /report.csv.*被拒绝/);
  assert.equal(tools[1].error, true);
  assert.equal(tools[1].messageId, 'read1');
  assert.equal(tools[0].durationMs, 0);
  assert.equal(tools[2].durationMs, 42);
  assert.equal(tools[3].depth, 1);
  assert.equal(tools[3].durationMs, 12);
  assert.equal(tools[4].durationMs, undefined);
  assert.equal(tools[4].error, true);
  assert.match(rows.find((r) => r.label === '技能')!.text, /search/);
  assert.match(rows.find((r) => r.label === '压缩')!.text, /30000/);
});

test('revalidates child links, distinguishes a missing receipt from live execution, rejects tampered logs', (t) => {
  const { message, trace, reader, source, file } = fixture(t);
  message('user', { role: 'user', content: 'go' });
  message('spawn', step(call('spawn_agent', { title: 'verify', prompt: 'PRIVATE_CHILD' })));
  message('childresult', {
    ...result('spawn_agent'),
    content: [text(JSON.stringify({ id: 'child', summary: 'PRIVATE_REPLY' }))],
  });
  const original = trace();
  assert.equal(original.at(-1)?.childId, 'child');
  assert.equal(original.at(-1)?.kind, 'child');
  assert.equal(reader.read({ ...source, allowChild: () => false }).at(-1)?.childId, undefined);
  assert.doesNotMatch(JSON.stringify(original), /PRIVATE/);
  message('next', step(call('run_shell', { command: 'curl -H "X-Token: PRIVATE_SECRET" example.com' })));
  const pending = trace().at(-1)!;
  assert.ok(!pending.running && !pending.error);
  assert.match(pending.text, /暂无回执/);
  const active = reader
    .read({
      ...source,
      running: [
        {
          id: 'pending',
          role: 'tool',
          text: '',
          running: true,
          at: 200,
          tool: 'run_shell',
          callId: 'reused',
        },
      ],
    })
    .at(-1)!;
  assert.equal(active.running, true);
  assert.equal(active.at, 200);
  assert.doesNotMatch(JSON.stringify(active), /PRIVATE|X-Token/);
  message('complete', { ...result('run_shell'), details: { exitCode: 0 } });
  assert.equal(trace().at(-1)?.id, pending.id);
  assert.match(trace().at(-1)!.text, /退出码 0/);
  assert.throws(() => reader.read({ ...source, piSessionId: 'other' }), /无法读取/);
  const alias = join(source.dataDir, 'alias_test.jsonl');
  symlinkSync(file, alias);
  assert.throws(() => reader.read({ ...source, file: alias }), /无法读取/);
  appendFileSync(file, 'PRIVATE_MALFORMED_JSON\n');
  assert.throws(trace, (error) => error instanceof Error && !error.message.includes('PRIVATE'));
});

test('caps output without resetting turn numbers and filters sensitive and non-public text', (t) => {
  const { message, trace } = fixture(t);
  for (let i = 0; i < 2100; i++) message('u' + i, { role: 'user', content: 'x'.repeat(2000) });
  message('a', {
    role: 'assistant',
    stopReason: 'error',
    errorMessage: 'PRIVATE_PROVIDER',
    content: [text('PRIVATE_PARTIAL')],
  });
  message('b', { role: 'assistant', stopReason: 'stop', content: [text('<think>PRIVATE_THINK</think>ok')] });
  message('c', { role: 'user', content: 'PRIVATE_BACKGROUND', forestTrace: { internal: true } });
  message('d', { role: 'user', content: 'PRIVATE_TEXT', forestTrace: { sensitive: true } });
  message('e', { role: 'user', content: 'data:image/png;base64,PRIVATE_PAYLOAD' });
  message('f', { role: 'user', content: 'PRIVATE_INVALID', forestMaterials: { length: -1 } });
  const rows = trace();
  assert.equal(rows.length, 1000);
  assert.equal(rows.at(-1)?.turn, 2103);
  assert.equal(rows[0].label, '显示范围');
  assert.ok(rows.every((r) => r.text.length <= 160 && (r.detail?.length ?? 0) <= 1200));
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

async function until(condition: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (condition()) return;
    await delay(30);
  }
  assert.fail('Timed out waiting for ' + condition.toString());
}

test('real Pi host shows live model and approval, then reopens the same bounded branch without a worker', async (t) => {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-trajectory-')));
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'AGENTS.md'), 'PRIVATE_PROJECT');
  writeFileSync(join(workspace, 'report.txt'), 'PRIVATE_FILE');
  const worker = join(base, 'worker.mjs');
  writeFileSync(
    worker,
    `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`,
  );
  const apiKey = 'PRIVATE_KEY_FIXTURE';
  let n = 0;
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    const frame = (delta: object, finish_reason: string | null) =>
      res.write(
        'data: ' +
          JSON.stringify({ id: 'fixture', model, choices: [{ index: 0, delta, finish_reason }] }) +
          '\n\n',
      );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const index = ++n;
    if (index === 1) {
      frame({ role: 'assistant', content: 'PRIVATE_INTERMEDIATE' }, null);
      await hold;
    }
    if (index < 3) {
      const tool =
        index === 1
          ? { name: 'read', arguments: '{"path":"report.txt"}' }
          : { name: 'run_shell', arguments: JSON.stringify({ command: 'printf PRIVATE_COMMAND' }) };
      frame(
        {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'call_' + index, type: 'function', function: tool }],
        },
        null,
      );
      frame({}, 'tool_calls');
    } else {
      frame({ role: 'assistant', content: 'answered' }, null);
      frame({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const open = () =>
    new PiHost(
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
  let host = open();
  t.after(async () => {
    release();
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(base, { recursive: true, force: true });
  });
  const chat = host.create({ workspace });
  const trace = () => host.trajectory(chat.id);
  assert.deepEqual(trace(), []);
  host.send({ id: chat.id, type: 'send', text: 'check ' + apiKey });
  await until(() => n === 1 && trace().some((r) => r.kind === 'assistant' && !!r.running));
  assert.doesNotMatch(JSON.stringify(trace()), /PRIVATE/);
  release();
  await until(() => host.pending(chat.id).length > 0);
  const active = trace();
  const shell = active.find((r) => r.label === 'run_shell');
  assert.ok(shell?.running);
  assert.ok(active.some((r) => r.label === '项目说明' && r.text.includes('AGENTS.md')));
  assert.ok(active.some((r) => r.label === '工具范围' && r.detail?.includes('run_shell')));
  assert.doesNotMatch(JSON.stringify(active), /PRIVATE/);
  host.answer(chat.id, host.pending(chat.id)[0].id, false);
  await until(() => chat.status === 'idle');
  const done = trace();
  assert.equal(done.filter((r) => r.kind === 'assistant').length, 3);
  assert.equal(done.find((r) => r.id === shell.id)?.error, true);
  assert.equal(done.at(-1)?.text, 'answered');
  assert.ok(
    done.some((r) => r.label === 'read' && r.text.includes('report.txt') && r.durationMs !== undefined),
  );
  assert.doesNotMatch(JSON.stringify(done), /PRIVATE/);
  await host.close();
  host = open();
  assert.deepEqual(trace(), done);
  assert.equal(n, 3);
});
