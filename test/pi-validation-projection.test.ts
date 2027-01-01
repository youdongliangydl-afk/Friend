import test from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments, type AssistantMessage, type ToolResultMessage, type ToolCall } from '@earendil-works/pi-ai';
import { Check } from 'typebox/value';
import { projectValidationError } from '../src/pi/validation-projection';
import { text } from '../src/pi/tool-execution';
import { createPiTools } from '../src/pi/tools';

const tools = createPiTools({ workspace: process.cwd() });
const samples: Record<string, ToolCall['arguments']> = {
  write: { path: 'file.txt', content: 'a'.repeat(30_000), overwrite: true },
  edit: { path: 'file.txt', oldText: 'abc', newText: '🚀\n"q"'.repeat(5_000), replace_all: false },
  run_shell: { command: 'echo ' + 'a'.repeat(2_000) },
};
function pair(name: string) {
  const call: ToolCall = { type: 'toolCall', id: 'c1', name, arguments: samples[name] };
  const tool = tools.find(t => t.name === name);
  assert(tool);
  let diagnostic: string;
  try { validateToolArguments(tool, call); assert.fail('unexpected success'); }
  catch (error) { assert(error instanceof Error); diagnostic = error.message; }
  assert.match(diagnostic, /^Validation failed for tool/);
  const source: AssistantMessage = { role: 'assistant', stopReason: 'toolUse', content: [call],
    api: 'openai-completions', model: 'test', provider: 'test', timestamp: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const result: ToolResultMessage = { role: 'toolResult', toolCallId: call.id, toolName: name, isError: true,
    content: [{ type: 'text', text: diagnostic }], timestamp: 2, details: {} };
  return { call, source, result, diagnostic };
}
for (const name of Object.keys(samples)) test('only the exact redundant SDK argument echo is removed for ' + name, () => {
  const { call, source, result, diagnostic } = pair(name);
  const rows = [source, result], copy = structuredClone(rows);
  const projected = projectValidationError(rows, 1, result);
  const block = projected.content[0];
  assert(block.type === 'text');
  assert.equal(block.text + '\n\nReceived arguments:\n' + JSON.stringify(call.arguments, null, 2), diagnostic);
  assert(projected.isError);
  assert.equal(projected.details, result.details);
  assert.deepEqual(rows, copy);
  assert.equal(projectValidationError([source, projected], 1, projected), projected);
});
test('retain unpaired, edited, executed, multi-call, nested, declined and unrelated errors', () => {
  const { call, source, result, diagnostic } = pair('write');
  for (const patch of [
    { id: 'other' }, { name: 'other' }, { argumentsError: 'broken' }, { namespace: 'elsewhere' },
    { arguments: { ...call.arguments, path: 'elsewhere.txt' } },
  ]) assert.equal(projectValidationError([{ ...source, content: [{ ...call, ...patch }] }, result], 1, result), result);
  const unmodified: Partial<ToolResultMessage>[] = [
    { isError: false }, { durationMs: 0 }, { details: { status: 'rejected' } }, { details: [] },
    { details: undefined }, { usage: source.usage }, { content: [] }, { content: [...result.content, ...result.content] },
    ...[diagnostic+' ', 'approval denied', 'Validation failed for tool "write":\n  - x\n\nReceived arguments:\n{}',
      diagnostic.replace('arguments:', 'parameters:')].map(text => ({ content: [{ type: 'text' as const, text }] })),
  ];
  for (const patch of unmodified) {
    const edited = { ...result, ...patch };
    assert.equal(projectValidationError([source, edited], 1, edited), edited);
  }
  assert.equal(projectValidationError([result], 0, result), result);
  assert.equal(projectValidationError([source, result, result], 1, result), result);
  assert.equal(projectValidationError([{ ...source, content: [call, call] }, result], 1, result), result);
  assert.equal(projectValidationError([{ ...source, stopReason: 'error' }, result], 1, result), result);
  assert.equal(projectValidationError([source, { role: 'user', content: 'x', timestamp: 3 }, result], 2, result), result);
});
test('implicit zero lower bound keeps both validators and positive limits intact', () => {
  const schema = text(3, 0);
  assert(!Object.hasOwn(schema, 'minLength'));
  assert.equal(Reflect.get(text(3), 'minLength'), 1);
  for (const s of ['', 'a', 'abc', 'abcd', '🚀🚀🚀', '🚀🚀🚀🚀', false, 0, null, []]) {
    const legacy = { ...schema, minLength: 0 };
    assert.equal(Check(schema, s), Check(legacy, s));
    function parsed(parameters: typeof schema) {
      try {
        return validateToolArguments({ name: 'x', description: 'sample', parameters: {
          type: 'object', properties: { s: parameters }, required: ['s'], additionalProperties: false,
        } }, { type: 'toolCall', id: '1', name: 'x', arguments: { s } });
      } catch (error) { return (error as Error).message; }
    }
    assert.deepEqual(parsed(schema), parsed(legacy));
  }
});
