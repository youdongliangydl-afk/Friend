import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  validateToolArguments, type AssistantMessage, type Model, type ToolCall, type ToolResultMessage,
} from '@earendil-works/pi-ai';
import type { AgentSession, SessionMessageEntry, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { deliveryCheck } from '../src/pi/completion-review';
import { continuesLastPage, readPageSize, type ContinueRead } from '../src/pi/read-continuation';
import { createPiTools, type PiToolReceipt, type PiToolsOptions } from '../src/pi/tools';

const pageSize = 40_000;
const path = 'sample.txt';
const source = 'x'.repeat(2 * pageSize) + '尾页\n';
const hash = createHash('sha256').update(source).digest('hex');
const readId = 'read-next';
const timestamp = 0;
const model: Model<'openai-completions'> = {
  id: 'fixture-model', name: 'Fixture', api: 'openai-completions', provider: 'fixture',
  baseUrl: 'https://fixture.invalid', reasoning: false, input: ['text'],
  contextWindow: 100_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function history() {
  const previousReceipt = {
    tool: 'read', callId: 'read-previous', status: 'ok', truncated: true,
    path, hash, content: source.slice(0, pageSize), offset: 0, nextOffset: pageSize,
  } satisfies PiToolReceipt;
  const previous: ToolResultMessage = {
    role: 'toolResult', toolName: 'read', toolCallId: 'read-previous', isError: false,
    content: [{ type: 'text', text: JSON.stringify(previousReceipt) }], details: previousReceipt, timestamp,
  };
  const nextCall: ToolCall = {
    type: 'toolCall', id: readId, name: 'read', arguments: { path, offset: pageSize, expectedHash: hash },
  };
  const assistant: AssistantMessage = {
    role: 'assistant', content: [nextCall], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
    stopReason: 'toolUse', timestamp,
  };
  const entryTime = new Date(timestamp).toISOString();
  const prior: SessionMessageEntry = {
    type: 'message', id: 'prior-result', parentId: 'prior-assistant', timestamp: entryTime, message: previous,
  };
  const leaf: SessionMessageEntry = {
    type: 'message', id: 'next-assistant', parentId: prior.id, timestamp: entryTime, message: assistant,
  };
  return { previousReceipt, previous, nextCall, assistant, prior, leaf };
}

type History = ReturnType<typeof history>;
type ContextUsage = ReturnType<AgentSession['getContextUsage']>;

function sessionMock(
  { prior, leaf }: History,
  getContextUsage: () => ContextUsage = () => ({ tokens: 5000, contextWindow: model.contextWindow, percent: 5 }),
  activeModel: AgentSession['model'] = model,
): AgentSession {
  const sessionManager = {
    getLeafEntry: () => leaf,
    getEntry: (id: string) => id === prior.id ? prior : undefined,
  } satisfies Pick<AgentSession['sessionManager'], 'getLeafEntry' | 'getEntry'>;
  const session = { model: activeModel, sessionManager, getContextUsage } satisfies
    Pick<AgentSession, 'model' | 'getContextUsage'> & { sessionManager: typeof sessionManager };
  return session as AgentSession;
}

const continuation: Parameters<ContinueRead> = [
  readId, path, hash, pageSize, Buffer.byteLength(JSON.stringify(source.slice(pageSize))),
];

test('read page sizing preserves explicit limits, ranges and original paging boundaries', () => {
  const allow: ContinueRead = () => assert.fail('this read must not consult continuation history');
  for (const maxChars of [1, pageSize, 60_000]) {
    assert.equal(readPageSize({ expectedHash: hash, maxChars }, source, pageSize, path, readId, allow), maxChars);
  }
  for (const input of [
    {}, { expectedHash: hash, startLine: 1 }, { expectedHash: hash, endLine: 2 },
    { expectedHash: hash, project: 'previous' },
  ]) {
    assert.equal(readPageSize(input, source, pageSize, path, readId, allow), pageSize);
  }
  const input = { expectedHash: hash };
  assert.equal(readPageSize(input, source.slice(pageSize), 0, path, readId, allow), pageSize);
  assert.equal(readPageSize(input, source, pageSize - 1, path, readId, allow), pageSize);
  assert.equal(readPageSize(input, source.slice(0, 2 * pageSize), pageSize, path, readId, allow), pageSize);
  assert.equal(readPageSize(input, source, pageSize, path, readId), pageSize);
  assert.equal(readPageSize(input, source, pageSize, path, readId, () => false), pageSize);
});

test('tail size counts UTF-8 and JSON escaping at the 4096-byte boundary', () => {
  const prefix = 'x'.repeat(2 * pageSize);
  const input = { expectedHash: hash };
  const reject: ContinueRead = () => assert.fail('oversized tails must not consult continuation history');
  for (const tail of ['a'.repeat(4096), '界'.repeat(1365) + 'a', '\n"'.repeat(1024), '\u0000'.repeat(682) + 'abcd']) {
    const file = prefix + tail;
    let observed: Parameters<ContinueRead> | undefined;
    const allow: ContinueRead = (...args) => { observed = args; return true; };
    assert.equal(Buffer.byteLength(JSON.stringify(tail)) - 2, 4096);
    assert.equal(readPageSize(input, file, pageSize, path, readId, allow), pageSize + tail.length);
    assert.deepEqual(observed, [readId, path, hash, pageSize, pageSize + 4096 + 2]);
    assert.equal(readPageSize(input, file + 'a', pageSize, path, readId, reject), pageSize);
  }
});

test('continuation matches exactly one current read to its immediately preceding successful page', () => {
  assert.equal(continuesLastPage(sessionMock(history()), ...continuation), true);
  const changes: Array<[string, (fixture: History) => void]> = [
    ['missing direct parent', ({ leaf }) => { leaf.parentId = 'elsewhere'; }],
    ['non-tool assistant stop', ({ assistant }) => { assistant.stopReason = 'stop'; }],
    ['different assistant model', ({ assistant }) => { assistant.model = 'different'; }],
    ['different assistant provider', ({ assistant }) => { assistant.provider = 'different'; }],
    ['different assistant API', ({ assistant }) => { assistant.api = 'openai-responses'; }],
    ['multiple concurrent tool calls', ({ assistant, nextCall }) => {
      assistant.content.push({ ...nextCall, id: 'second-call' });
    }],
    ['different current call', ({ nextCall }) => { nextCall.id = 'other-call'; }],
    ['different current tool', ({ nextCall }) => { nextCall.name = 'grep'; }],
    ['misbound prior receipt', ({ previous }) => { previous.toolCallId = 'different-prior-call'; }],
    ['same previous and current call', ({ previous, previousReceipt }) => {
      previous.toolCallId = readId;
      previousReceipt.callId = readId;
    }],
    ['different prior tool', ({ previous }) => { previous.toolName = 'list'; }],
    ['prior error', ({ previous }) => { previous.isError = true; }],
    ['missing prior receipt', ({ previous }) => { delete previous.details; }],
    ['failed prior receipt', ({ previous, previousReceipt }) => {
      previous.details = { ...previousReceipt, status: 'conflict' };
    }],
    ['nontruncated prior receipt', ({ previousReceipt }) => { previousReceipt.truncated = false; }],
    ['different prior path', ({ previousReceipt }) => { previousReceipt.path = 'elsewhere.txt'; }],
    ['different prior hash', ({ previousReceipt }) => { previousReceipt.hash = 'a'.repeat(64); }],
    ['different prior nextOffset', ({ previousReceipt }) => { previousReceipt.nextOffset++; }],
    ['noncontiguous prior content', ({ previousReceipt }) => { previousReceipt.content = 'short'; }],
    ['original workspace receipt', ({ previous, previousReceipt }) => {
      previous.details = { ...previousReceipt, priorWorkspace: true };
    }],
    ['document text receipt', ({ previous, previousReceipt }) => {
      previous.details = { ...previousReceipt, documentText: true };
    }],
  ];
  for (const [label, change] of changes) {
    const fixture = history();
    change(fixture);
    assert.equal(continuesLastPage(sessionMock(fixture), ...continuation), false, label);
  }
  for (const active of [{ ...model, api: 'openai-responses' }, { ...model, provider: 'friend-mmx' }]) {
    const fixture = history();
    fixture.assistant.api = active.api;
    fixture.assistant.provider = active.provider;
    assert.equal(continuesLastPage(sessionMock(fixture, undefined, active), ...continuation), false);
  }
});

test('context headroom reserves the serialized page, model output and protocol envelope', () => {
  const tokens = model.contextWindow - continuation[4] - model.maxTokens - 8192;
  const exact = { contextWindow: model.contextWindow, tokens, percent: null };
  assert.equal(continuesLastPage(sessionMock(history(), () => exact), ...continuation), true);
  for (const usage of [
    undefined, { ...exact, tokens: tokens + 1 }, { ...exact, tokens: null },
    { ...exact, tokens: -1 }, { ...exact, contextWindow: exact.contextWindow + 1 },
  ]) {
    assert.equal(continuesLastPage(sessionMock(history(), () => usage), ...continuation), false);
  }
  const unavailable = () => { throw new Error('context usage unavailable'); };
  assert.equal(continuesLastPage(sessionMock(history(), unavailable), ...continuation), false);
});

async function workspaceFixture(t: TestContext) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'friend-pi-read-continuation-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, path), source);
  await writeFile(join(workspace, 'unassigned.txt'), source);
  return workspace;
}

function toolFor(options: PiToolsOptions, name: string) {
  const tool = createPiTools(options).find((definition) => definition.name === name);
  assert.ok(tool, name);
  return tool;
}

function prepare(tool: ToolDefinition, args: ToolCall['arguments']) {
  assert.ok(tool.prepareArguments);
  const prepared = tool.prepareArguments(args) as ToolCall['arguments'];
  return validateToolArguments(tool, { type: 'toolCall', id: readId, name: tool.name, arguments: prepared });
}

async function execute(tool: ToolDefinition, args: ToolCall['arguments'], id = readId, signal?: AbortSignal) {
  const result = await tool.execute(id, prepare(tool, args), signal, undefined, undefined as never);
  return { failed: result.isError, details: result.details as PiToolReceipt };
}

test('default read returns an ordinary first page and extends only a proven continuation', async (t) => {
  const workspace = await workspaceFixture(t);
  const fixture = history();
  const read = toolFor({ workspace, continueRead: (...args) => continuesLastPage(sessionMock(fixture), ...args) }, 'read');
  const first = await execute(read, { path }, 'read-previous');
  assert.equal(first.failed, false);
  assert.equal(first.details.content, source.slice(0, pageSize));
  assert.equal(first.details.hash, hash);
  assert.equal(first.details.nextOffset, pageSize);
  assert.equal(first.details.truncated, true);

  const args = { path, offset: pageSize, expectedHash: hash.toUpperCase() };
  const next = await execute(read, args);
  assert.equal(args.expectedHash, hash.toUpperCase());
  assert.equal(next.failed, false);
  assert.equal(next.details.offset, first.details.nextOffset);
  assert.equal(next.details.hash, first.details.hash);
  assert.equal(next.details.content, source.slice(pageSize));
  assert.equal(next.details.truncated, undefined);
  assert.equal(next.details.nextOffset, undefined);

  const limited = await execute(read, { ...args, maxChars: pageSize });
  assert.equal(limited.details.content, source.slice(pageSize, 2 * pageSize));
  assert.equal(limited.details.nextOffset, 2 * pageSize);
  assert.equal(limited.details.truncated, true);
  const ranged = await execute(read, { ...args, startLine: 1, endLine: 1 });
  assert.equal(ranged.details.nextOffset, 2 * pageSize);
  assert.equal(ranged.details.truncated, true);

  const cancelled = await execute(read, args, readId, AbortSignal.abort());
  assert.equal(cancelled.details.status, 'cancelled');
  assert.equal(cancelled.details.content, undefined);
});

test('case-compatible SHA arguments preserve schema, digest checks and file scope', async (t) => {
  const workspace = await workspaceFixture(t);
  const uppercase = hash.toUpperCase();
  const mixedCase = uppercase.slice(0, 32) + hash.slice(32);
  const mismatch = (hash[0] === 'a' ? 'b' : 'a') + hash.slice(1);
  for (const [name, key] of [['read', 'expectedHash'], ['verify_deliverable', 'expectedSha256']] as const) {
    const tool = toolFor({ workspace, readFiles: [path] }, name);
    const original = Object.freeze({ path, [key]: mixedCase });
    assert.equal(prepare(tool, original)[key], hash);
    assert.equal(original[key], mixedCase);
    const match = await execute(tool, original);
    assert.equal(match.failed, false);
    assert.equal(match.details.hash, hash);
    if (name === 'verify_deliverable') assert.equal(match.details.verified, true);

    const different = await execute(tool, { path, [key]: mismatch.toUpperCase() });
    assert.equal(different.failed, true);
    if (name === 'read') assert.equal(different.details.status, 'conflict');
    else {
      assert.equal(different.details.verified, false);
      assert.ok(Array.isArray(different.details.checks));
      assert.deepEqual(different.details.checks.find(({ name }) => name === 'sha256'), {
        name: 'sha256', status: 'failed', expected: mismatch, actual: hash,
      });
    }
    for (const invalid of ['G' + uppercase.slice(1), uppercase.slice(1), uppercase + 'a', uppercase + '\n']) {
      const proposed = { path, [key]: invalid };
      assert.equal(tool.prepareArguments?.(proposed), proposed);
      assert.throws(() => prepare(tool, proposed), /Validation failed/);
    }
    assert.throws(() => prepare(tool, { path: 'unassigned.txt', [key]: uppercase }), /Validation failed/);
    const unscoped = toolFor({ workspace }, name);
    const traversal = await execute(unscoped, { path: '../unassigned.txt', [key]: uppercase });
    assert.equal(traversal.failed, true);
    assert.equal(traversal.details.content, undefined);
    assert.equal(traversal.details.verified, undefined);
  }
});

test('mixed-case review status accepts grounded delivery and keeps genuinely missing evidence missing', () => {
  const sources = { request: '给出文件编号和合计。', answer: '文件编号 SAMPLE-47，合计 7 项。', results: ['文件编号 SAMPLE-47'] };
  const first = { requestQuote: '文件编号', status: 'DeLiVeReD', answerQuote: '文件编号 SAMPLE-47', requiredValues: ['SAMPLE-47'] };
  const total = { requestQuote: '合计', status: 'DELIVERED', answerQuote: '合计 7 项' };
  const delivered = deliveryCheck(JSON.stringify({ status: 'complete', requirements: [first, total] }), sources);
  assert.equal(delivered.status, 'complete');
  assert.deepEqual(delivered.requirements.map((item) => item.status), ['delivered', 'delivered']);

  const partial = { ...sources, answer: first.answerQuote };
  const missing = { ...total, status: 'mIsSiNg', answerQuote: first.answerQuote, missing: '合计数量' };
  const checked = deliveryCheck(JSON.stringify({ status: 'missing', requirements: [first, missing] }), partial);
  assert.equal(checked.status, 'missing');
  assert.deepEqual(checked.missing, [{ requestQuote: '合计', answerQuote: first.answerQuote, missing: '合计数量' }]);

  const missingValue = deliveryCheck(JSON.stringify({ status: 'complete', requirements: [
    { ...first, answerQuote: '文件编号' }, total,
  ] }), { ...sources, answer: '文件编号待确认，合计 7 项。' });
  assert.equal(missingValue.status, 'missing');
  assert.match(missingValue.missing[0].missing, /SAMPLE-47/);
});

test('status normalization cannot apply to evidence quotes, required literals or checklist identity', () => {
  const sources = { request: '给出 Artifact ID。', answer: 'Artifact ID SAMPLE-47。', results: ['ID SAMPLE-47'] };
  const grounded = { requestQuote: 'Artifact ID', status: 'DELIVERED', answerQuote: 'ID SAMPLE-47', requiredValues: ['SAMPLE-47'] };
  function check(item: object, constraints?: Parameters<typeof deliveryCheck>[1]['constraints']) {
    return deliveryCheck(JSON.stringify({ status: 'complete', requirements: [item] }), { ...sources, constraints });
  }
  for (const item of [
    { ...grounded, requestQuote: 'artifact id' },
    { ...grounded, answerQuote: 'ID sample-47' },
    { ...grounded, requiredValues: ['sample-47'] },
    { ...grounded, status: ' DELIVERED ' },
    { ...grounded, status: 'DELIVERED!' },
  ]) {
    assert.equal(check(item).status, 'unknown');
  }
  const original = [{ ...grounded, status: 'delivered' as const }];
  const recheck = { requirementId: 1, answerQuote: grounded.answerQuote, status: 'dELIVERED' };
  assert.equal(check(recheck, original).status, 'complete');
  assert.equal(check({ ...recheck, requirementId: 2 }, original).status, 'unknown');
  assert.equal(check({ ...recheck, requestQuote: 'artifact id' }, original).status, 'unknown');
});
