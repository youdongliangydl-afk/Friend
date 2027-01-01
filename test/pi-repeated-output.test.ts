import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { compactWorkOutputs } from '../src/pi/repeated-output';
import { projectShellHistory } from '../src/pi/shell-projection';

const model = { api: 'openai-completions', provider: 'friend-test', id: 'mock-model' } as const;
const output = '核对 "quoted" \\ 路径 😀\n'.repeat(80);

function assistant(...calls: ToolCall[]): AssistantMessage {
  return {
    role: 'assistant', stopReason: 'toolUse', content: calls, api: model.api, provider: model.provider,
    model: model.id, timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function shell(id: string, stdout = output, command = 'cat report.txt', explicitOptions = true) {
  const cwd = explicitOptions ? (id === 'a' ? 'drafts' : 'copies') : '.';
  const timeoutMs = explicitOptions ? (id === 'a' ? 10_000 : 20_000) : 30_000;
  const call: ToolCall = { type: 'toolCall', name: 'run_shell', id,
    arguments: { command, ...(explicitOptions && { cwd, timeoutMs }) } };
  const receipt = { exitCode: 0, signal: null, output: stdout, truncated: false,
    durationMs: id === 'a' ? 10 : 15, command, cwd, timeoutMs, startedAt: id === 'a' ? 100 : 200 };
  const result: ToolResultMessage = {
    role: 'toolResult', toolName: call.name, toolCallId: id, isError: false, timestamp: receipt.startedAt,
    details: { ...receipt, tool: call.name, callId: id, status: 'ok' },
    content: [{ type: 'text', text: JSON.stringify(receipt) }],
  };
  return { call, receipt, result };
}

function file(path: string, content = output) {
  const bytes = Buffer.from(content, 'utf8');
  return { path, content, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, ok: true } as const;
}

type BatchItem = ReturnType<typeof file> | { path: string; ok: false; error: string };

function batch(id: string, items: BatchItem[], extra: { numericColumns?: {
  field: string; min: number; minFiles: string[]; max: number; maxFiles: string[]; sum: number;
}[] } = {}) {
  const call: ToolCall = { type: 'toolCall', name: 'read_batch', id, arguments: { paths: items.map(item => item.path) } };
  const succeeded = items.filter(item => item.ok).length;
  const receipt = { items, succeeded, failed: items.length - succeeded, ...extra };
  const result: ToolResultMessage = {
    role: 'toolResult', toolName: call.name, toolCallId: id, isError: false, timestamp: 2,
    details: { ...receipt, tool: call.name, callId: id, status: 'ok' },
    content: [{ type: 'text', text: JSON.stringify(receipt) }],
  };
  return { call, receipt, result };
}

function resultAt(message: AgentMessage) {
  assert(message.role === 'toolResult');
  return message;
}

function textAt(message: AgentMessage) {
  const block = resultAt(message).content[0];
  assert(block.type === 'text');
  return block.text;
}

test('shell followers refer to the first full output and retain their own command and receipt identity', () => {
  const first = shell('a');
  const second = shell('b', output, 'sed -n p report.txt');
  const third = shell('c', output, 'awk 1 report.txt');
  const history = [assistant(first.call), first.result, assistant(second.call, third.call), second.result, third.result];
  const projected = projectShellHistory(history);
  const snapshot = structuredClone(projected);
  const fullHistory = structuredClone(history);
  const compact = compactWorkOutputs(projected, model);

  for (const position of [0, 1, 2]) assert.equal(compact[position], projected[position]);
  assert.deepEqual(projected, snapshot);
  assert.deepEqual(history, fullHistory);
  const full = JSON.parse(textAt(compact[1]));
  assert.equal(full.output, output);
  for (const [position, entry] of [[3, second], [4, third]] as const) {
    const reduced = resultAt(compact[position]);
    const original = resultAt(projected[position]);
    assert.notEqual(reduced, original);
    assert.equal(reduced.details, entry.result.details);
    assert.deepEqual({ ...reduced, content: original.content }, original);
    assert(textAt(reduced).length < textAt(original).length);
    const { outputSameAsToolCallId, ...remaining } = JSON.parse(textAt(reduced));
    assert.equal(outputSameAsToolCallId, first.call.id);
    assert(!Object.hasOwn(remaining, 'output'));
    const restored = { ...remaining, output: full.output };
    assert.deepEqual(restored, JSON.parse(textAt(original)));
    assert.deepEqual({ ...entry.call.arguments, ...restored }, entry.receipt);
  }
});

test('shell outputs can match inside the first complete tool group at the UTF-16 threshold', () => {
  const exactly = '😀'.repeat(512);
  const below = 'x' + exactly.slice(2);
  const different = exactly.slice(2) + '🙂';
  for (const [a, b, expected] of [[exactly, exactly, true], [below, below, false], [exactly, different, false]] as const) {
    const first = shell('a', a), second = shell('b', b);
    const projected = projectShellHistory([assistant(first.call, second.call), first.result, second.result]);
    const compact = compactWorkOutputs(projected, model);
    assert.equal(JSON.parse(textAt(compact[1])).output, a);
    assert.equal(JSON.parse(textAt(compact[2])).outputSameAsToolCallId, expected ? 'a' : undefined);
    if (!expected) assert.deepEqual(compact, projected);
  }
});

test('a changed shell output starts a fresh reference sequence and default options remain visible', () => {
  const earlier = shell('a'), changed = shell('b', output + 'different');
  const first = shell('c', output, 'cat report.txt', false), second = shell('d', output, 'cat report.txt', false);
  const projected = projectShellHistory([
    assistant(earlier.call), earlier.result, assistant(changed.call), changed.result,
    assistant(first.call), first.result, assistant(second.call), second.result,
  ]);
  const compact = compactWorkOutputs(projected, model);
  assert.deepEqual(compact.slice(0, 7), projected.slice(0, 7));
  const { outputSameAsToolCallId, ...remaining } = JSON.parse(textAt(compact[7]));
  assert.equal(outputSameAsToolCallId, first.call.id);
  assert.equal(remaining.cwd, '.');
  assert.equal(remaining.timeoutMs, 30_000);
  assert.deepEqual({ ...remaining, output }, JSON.parse(textAt(projected[7])));
});

test('shell repeats stay full across user, assistant, summary, model, provider and API boundaries', () => {
  const first = shell('a'), second = shell('b');
  const firstTurn = assistant(first.call), nextTurn = assistant(second.call);
  const boundaries: AgentMessage[] = [
    { role: 'user', timestamp: 2, content: '新要求' },
    { ...assistant(), stopReason: 'stop', content: [{ type: 'text', text: '这一轮已结束。' }] },
    { role: 'compactionSummary', timestamp: 2, summary: '先前操作摘要', tokensBefore: 2000 },
    { role: 'branchSummary', timestamp: 2, summary: '分支摘要', fromId: 'branch' },
  ];
  for (const separator of boundaries) {
    const projected = projectShellHistory([firstTurn, first.result, separator, nextTurn, second.result]);
    assert.deepEqual(compactWorkOutputs(projected, model), projected, separator.role);
  }
  for (const identity of [{ model: 'old-model' }, { provider: 'another-provider' }, { api: 'anthropic-messages' as const }]) {
    for (const turns of [[{ ...firstTurn, ...identity }, nextTurn], [firstTurn, { ...nextTurn, ...identity }]]) {
      const projected = projectShellHistory([turns[0], first.result, turns[1], second.result]);
      assert.deepEqual(compactWorkOutputs(projected, model), projected, JSON.stringify(identity));
    }
  }
  const unsupported = { api: 'anthropic-messages' } as const;
  const projected = projectShellHistory([
    { ...firstTurn, ...unsupported }, first.result, { ...nextTurn, ...unsupported }, second.result,
  ]);
  assert.deepEqual(compactWorkOutputs(projected, { ...model, ...unsupported }), projected);
});

test('shell repeats require two complete ordered groups of verified successful results', () => {
  const first = shell('a'), second = shell('b'), third = shell('c');
  const nextTurn = assistant(second.call);
  const badResults: [string, ToolResultMessage][] = [
    ['failure flag', { ...first.result, isError: true }],
    ['cancelled', { ...first.result, details: { ...first.receipt, tool: 'run_shell', callId: 'a', status: 'cancelled' } }],
    ['truncated', { ...first.result, details: { ...first.receipt, tool: 'run_shell', callId: 'a', status: 'ok', truncated: true } }],
    ['wrong result ID', { ...first.result, toolCallId: 'wrong' }],
    ['wrong detail ID', { ...first.result, details: { ...first.receipt, tool: 'run_shell', callId: 'wrong', status: 'ok' } }],
    ['wrong tool name', { ...first.result, toolName: 'read_batch' }],
  ];
  for (const [reason, result] of badResults) {
    for (const history of [
      [assistant(first.call), result, nextTurn, second.result],
      [nextTurn, second.result, assistant(first.call), result],
    ]) {
      const projected = projectShellHistory(history);
      assert.deepEqual(compactWorkOutputs(projected, model), projected, reason);
    }
  }
  const completeSource = [assistant(first.call), first.result];
  for (const history of [
    [...completeSource, assistant(second.call, third.call), second.result],
    [...completeSource, assistant(second.call, third.call), third.result, second.result],
    [...completeSource, assistant(second.call, third.call), second.result, { ...third.result, isError: true }],
    [...completeSource, nextTurn, second.result, second.result],
    [...completeSource, { ...nextTurn, stopReason: 'error' as const }, second.result],
    [...completeSource, { ...nextTurn, stopReason: 'aborted' as const }, second.result],
    [assistant(first.call, third.call), first.result, nextTurn, second.result],
    [...completeSource, assistant(first.call), first.result],
    [...completeSource, nextTurn, second.result, assistant(first.call), first.result],
  ]) {
    const projected = projectShellHistory(history);
    assert.deepEqual(compactWorkOutputs(projected, model), projected);
  }
});

test('shell repeats stay full when the model text is edited or disagrees with receipt details', () => {
  const first = shell('a'), second = shell('b');
  const projected = projectShellHistory([assistant(first.call), first.result, assistant(second.call), second.result]);
  const result = resultAt(projected[3]);
  const text = textAt(result);
  for (const altered of [
    `${text}\n`,
    '{"output":"other",' + text.slice(1),
    JSON.stringify({ ...JSON.parse(text), output: output + '!' }),
    JSON.stringify({ ...JSON.parse(text), exitCode: 1 }),
    JSON.stringify({ ...JSON.parse(text), durationMs: second.receipt.durationMs + 1 }),
  ]) {
    const unsafe = [...projected.slice(0, -1), { ...result, content: [{ type: 'text' as const, text: altered }] }];
    assert.deepEqual(compactWorkOutputs(unsafe, model), unsafe);
  }
});

test('read_batch retains full sources, hash, size and aggregates with references local to each batch', () => {
  const body = JSON.stringify({ score: 17, label: output });
  const files = [file('a.json', body), file('b.json', body), file('c.json', body), file('d.json', JSON.stringify({ score: 6 }))];
  const columns = [{ field: 'score', min: 6, minFiles: ['d.json'], max: 17,
    maxFiles: ['a.json', 'b.json', 'c.json'], sum: 57 }];
  const first = batch('r1', files, { numericColumns: columns });
  const exact = '😀'.repeat(512);
  const second = batch('r2', [file('other.json', body), file('copy.json', body), file('exact.txt', exact),
    file('exact-copy.txt', exact)]);
  const history = [assistant(first.call), first.result, assistant(second.call), second.result];
  const snapshot = structuredClone(history);
  const compact = compactWorkOutputs(history, model);
  assert.deepEqual(history, snapshot);
  for (const [position, entry, sources] of [[1, first, [[1, 0], [2, 0]]], [3, second, [[1, 0], [3, 2]]]] as const) {
    const reduced = resultAt(compact[position]);
    assert.equal(reduced.details, entry.result.details);
    assert.deepEqual({ ...reduced, content: entry.result.content }, entry.result);
    assert(textAt(reduced).length < textAt(entry.result).length);
    const parsed = JSON.parse(textAt(reduced));
    for (const [target, source] of sources) {
      const lead = parsed.items[source];
      assert.deepEqual(lead, entry.receipt.items[source]);
      assert(lead.ok);
      const { contentSameAsPath, ...remaining } = parsed.items[target];
      assert.equal(contentSameAsPath, lead.path);
      assert(!Object.hasOwn(remaining, 'content'));
      parsed.items[target] = { ...remaining, content: lead.content };
    }
    assert.deepEqual(parsed, entry.receipt);
  }
});

test('read_batch keeps short, partial, ambiguous and inconsistent receipts verbatim', () => {
  const a = file('a.txt'), b = file('b.txt');
  const small = 'x' + '😀'.repeat(511);
  const cases: [string, BatchItem[]][] = [
    ['partial batch', [a, b, { path: 'missing.txt', ok: false, error: '文件无法读取。' }]],
    ['short content', [file('a.txt', small), file('b.txt', small)]],
    ['conflicting size', [a, { ...b, size: b.size + 1 }]],
    ['conflicting hash', [a, { ...b, sha256: '0'.repeat(64) }]],
    ['conflicting content with same hash and size', [a, { ...b, content: '异' + output.slice(1) }]],
    ['duplicate path', [a, a]],
  ];
  for (const [reason, items] of cases) {
    const entry = batch('read', items);
    const history = [assistant(entry.call), entry.result];
    assert.deepEqual(compactWorkOutputs(history, model), history, reason);
  }
  const entry = batch('read', [a, b]);
  for (const result of [
    { ...entry.result, toolCallId: 'wrong' },
    { ...entry.result, isError: true },
    { ...entry.result, details: { ...entry.receipt, tool: 'read_batch', callId: 'wrong', status: 'ok' } },
    { ...entry.result, content: [{ type: 'text' as const, text: JSON.stringify({ ...entry.receipt, succeeded: 1 }) }] },
    { ...entry.result, content: [{ type: 'text' as const, text: JSON.stringify(entry.receipt, null, 2) }] },
  ]) {
    const history = [assistant(entry.call), result];
    assert.deepEqual(compactWorkOutputs(history, model), history);
  }
  const loneA = batch('read-a', [a]), loneB = batch('read-b', [b]);
  const history = [assistant(loneA.call), loneA.result, assistant(loneB.call), loneB.result];
  assert.deepEqual(compactWorkOutputs(history, model), history);
});
