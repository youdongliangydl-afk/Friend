import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../src/pi/shared';
import { conversationContexts, includesContext, matchSnippet } from '../src/pi/renderer/finder-context';

const row = (id: string, role: Message['role'], text = '', fields: Partial<Message> = {}): Message => ({
  id,
  role,
  text,
  at: 0,
  ...fields,
});

test('finder filters retain turn numbering through attachments, tools and background boundaries', () => {
  const contexts = conversationContexts([
    row('intro', 'assistant', 'hello'),
    row('q1', 'user', '', { materials: [{ name: 'report.txt' }] }),
    row('tool', 'tool', 'result'),
    row('answer', 'assistant', 'done'),
    row('background', 'assistant', 'spontaneous', { backgroundStart: 1 }),
    row('q2', 'user', 'next'),
  ]);
  assert.deepEqual(contexts.get('answer'), { role: 'assistant', turn: { id: 'q1', number: 1 } });
  assert.deepEqual(contexts.get('streaming')?.turn, { id: 'q2', number: 2 });
  const marks = new Set(['q1']);
  assert.ok(includesContext('marked', contexts.get('tool'), marks));
  assert.ok(includesContext('marked', contexts.get('answer'), marks));
  assert.ok(!includesContext('marked', contexts.get('background'), marks));
  assert.ok(!includesContext('marked', contexts.get('q2'), marks));
  assert.ok(includesContext('user', contexts.get('q1'), marks));
  assert.ok(!includesContext('assistant', contexts.get('tool'), marks));
  assert.ok(includesContext('assistant', contexts.get('streaming'), marks));
});

test('finder excerpts keep literal match casing and avoid clipped surrogate pairs', () => {
  const prefix = '一' + '🌲'.repeat(14) + '二';
  const text = prefix + 'FINDER-MARK' + '🌲'.repeat(26);
  const snippet = matchSnippet(text, prefix.length, 'FINDER-MARK'.length);
  assert.equal(snippet.match, 'FINDER-MARK');
  assert.match(snippet.before, /^…/);
  assert.match(snippet.after, /…$/);
  assert.ok(!/[\uD800-\uDFFF]/u.test(snippet.before + snippet.after));
});
