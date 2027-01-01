import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { projectShellResult, projectShellHistory } from '../src/pi/shell-projection';

const command = 'printf "产品\\n"';
const call = { type: 'toolCall' as const, id: 'c1', name: 'run_shell', arguments: { command } };
const assistant: AssistantMessage = {
  role: 'assistant', stopReason: 'toolUse', content: [call], api: 'openai-completions', provider: 'test',
  model: 'test', timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};
const record = { command, output: '产品\n', truncated: false, exitCode: 0, signal: null,
  cwd: '.', timeoutMs: 30000, startedAt: 12, durationMs: 45 };
const text = JSON.stringify(record);
const details = { ...record, tool: 'run_shell', status: 'ok', callId: 'c1' };
const result: ToolResultMessage = { role: 'toolResult', toolCallId: 'c1', toolName: 'run_shell', isError: false,
  timestamp: 57, details, content: [{ type: 'text', text }] };

test('a successful shell pair loses only the duplicated command in the model projection', () => {
  const before = structuredClone([assistant, result]);
  const compact = projectShellResult(assistant, result);
  assert.notEqual(compact, result);
  assert.equal(compact.details, details);
  const part = compact.content[0];
  assert(part.type === 'text');
  assert(part.text.length < text.length);
  assert(!Object.hasOwn(JSON.parse(part.text), 'command'));
  assert.deepEqual({ command: call.arguments.command, ...JSON.parse(part.text) }, record);
  assert.deepEqual([assistant, result], before);
  assert.equal(projectShellResult(assistant, compact), compact);
});

test('partial, failed, unpaired, managed, edited and ambiguous records pass through unchanged', () => {
  for (const previous of [
    undefined, { role: 'user' as const, content: command, timestamp: 2 },
    { ...assistant, stopReason: 'error' as const },
    { ...assistant, content: [call, { ...call, id: 'c2' }] },
    { ...assistant, content: [{ ...call, id: 'c2' }] },
    { ...assistant, content: [{ ...call, name: 'other' }] },
    { ...assistant, content: [{ ...call, arguments: { command: 'printf other' } }] },
  ]) assert.equal(projectShellResult(previous, result), result);
  const overrides: Record<string, string | number | boolean | Record<string, never>>[] = [{ status: 'unknown' }, { status: 'rejected' }, { exitCode: 1 }, { truncated: true },
        { command: '' }, { output: 'other' }, { projectChange: {} }, { callId: 'other' }];
  const changes: Partial<ToolResultMessage>[] = [
    { isError: true }, { toolName: 'read' }, { toolCallId: 'other' }, { details: undefined },
    { content: [] }, { content: [...result.content, ...result.content] },
    ...overrides.map(patch => ({ details: { ...details, ...patch } })),
    ...['null', 'bad', JSON.stringify({ ...record, command: 'other' }), '{"command":"x",' + text.slice(1),
      JSON.stringify({ ...record, output: 'other' }), JSON.stringify({ ...record, exitCode: 1 })]
      .map(text => ({ content: [{ type: 'text' as const, text }] })),
  ];
  for (const patch of changes) {
    const unverified = { ...result, ...patch };
    assert.equal(projectShellResult(assistant, unverified), unverified);
  }
});

test('a complete multi-call batch removes only duplicated command text, including mixed tools', () => {
  const other = { ...call, id: 'c2', arguments: { command: 'printf x' } };
  const rec2 = { ...record, ...other.arguments, output: 'x' };
  const second: ToolResultMessage = { ...result, toolCallId: 'c2', details: { ...details, ...rec2, callId: 'c2' },
    content: [{ type: 'text', text: JSON.stringify(rec2) }] };
  const read = { ...call, name: 'read', id: 'c3', arguments: { path: 'report.csv' } };
  const reply: ToolResultMessage = { ...result, toolCallId: 'c3', toolName: 'read', details: {} };
  const header = { ...assistant, content: [call, read, other] };
  const rows = [header, result, reply, second];
  const snapshot = structuredClone(rows);
  const out = projectShellHistory(rows);
  assert.deepEqual(rows, snapshot);
  assert.equal(out[0], header);
  assert.equal(out[2], reply);
  for (const i of [1, 3]) {
    const projected = out[i] as ToolResultMessage;
    const original = rows[i] as ToolResultMessage;
    assert.equal(projected.details, original.details);
    const block = projected.content[0], full = original.content[0];
    assert(block.type === 'text' && full.type === 'text');
    assert(!Object.hasOwn(JSON.parse(block.text), 'command'));
    assert.deepEqual({ ...JSON.parse(block.text), command: (i === 1 ? call : other).arguments.command },
      JSON.parse(full.text));
  }
  const blocked = { ...second, isError: true };
  for (const unsafe of [
    [header, result], [header, result, reply, blocked], [header, result, reply, second, second],
    [header, result, { ...reply, isError: true }, second], [header, second, reply, result],
    [header, result, reply, { ...second, details: { ...rec2, status: 'ok', tool: 'run_shell', callId: 'other' } }],
    [{ ...assistant, content: [call, call] }, result, result],
    [header, result, reply, { ...second, content: [{ type: 'text' as const, text: '{}' }] }],
    [header, result, { role: 'user' as const, content: 'interrupted', timestamp: 9 }, reply, second],
  ]) assert.equal(projectShellHistory(unsafe), unsafe);
});

test('model view keeps defaults but removes exact repeated shell options without touching the log', () => {
  for (const output of ['success', '回执\n\\"command\":😀'.repeat(2048)]) {
    const body = { exitCode: 0, signal: null, output, truncated: false, durationMs: 23,
      command, cwd: 'drafts', timeoutMs: 60000, startedAt: 123456 };
    const raw: ToolResultMessage = { ...result, content: [{ type: 'text', text: JSON.stringify(body) }],
      details: { ...details, ...body } };
    const snapshot = structuredClone(raw);
    const cases: Record<string, string | number>[] = [
      {}, { cwd: 'drafts' }, { timeoutMs: 60000 }, { cwd: 'drafts', timeoutMs: 60000 },
      { cwd: '.', timeoutMs: 60001 },
    ];
    for (const options of cases) {
      const source = { ...assistant, content: [{ ...call, arguments: { command, ...options } }] };
      const block = projectShellResult(source, raw).content[0];
      assert(block.type === 'text');
      const projected = JSON.parse(block.text);
      assert.equal(Object.hasOwn(projected, 'cwd'), options.cwd !== body.cwd);
      assert.equal(Object.hasOwn(projected, 'timeoutMs'), options.timeoutMs !== body.timeoutMs);
      assert.deepEqual({ ...source.content[0].arguments, ...projected }, body);
      assert.deepEqual(raw, snapshot);
      assert.equal(projected.output, output);
    }
    const source = { ...assistant, content: [{ ...call, arguments: { command, cwd: body.cwd, timeoutMs: body.timeoutMs } }] };
    const legacy = { ...raw, details: { ...details, output, cwd: 'different', timeoutMs: 4 } };
    const fallback = projectShellResult(source, legacy).content[0];
    assert(fallback.type === 'text');
    assert.deepEqual({ command, ...JSON.parse(fallback.text) }, body);
    const extra = { ...body, additional: ['preserve me'] };
    const old = projectShellResult(source, { ...raw, content: [{ type: 'text', text: JSON.stringify(extra) }] }).content[0];
    assert(old.type === 'text');
    assert.deepEqual({ ...source.content[0].arguments, ...JSON.parse(old.text) }, extra);
    for (const bad of [JSON.stringify(body, null, 2), '{"output":"extraneous",' + JSON.stringify(body).slice(1),
      JSON.stringify({ ...body, output: output + '!' })]) {
      const invalid: ToolResultMessage = { ...raw, content: [{ type: 'text', text: bad }] };
      assert.equal(projectShellResult(source, invalid), invalid);
    }
  }
});
