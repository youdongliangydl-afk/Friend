import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AssistantToolLoopGuard,
  isToolRoundExempt,
  LOOP_BLOCK_AT,
  LOOP_BLOCKED_TEXT,
  LOOP_LIMIT_TEXT,
  LOOP_NOTICE_AT,
  LOOP_NOTICE_TEXT,
  toolCallSignature,
  toolResultDigest,
} from '../src/pi/round-budget';

function round(guard: AssistantToolLoopGuard, name: string, input: unknown, result: unknown, id: string) {
  guard.noteRequest();
  const decision = guard.checkToolCall(name, input, id);
  if (!decision) guard.observeToolResult(id, result);
  return decision;
}

test('tool signatures treat equivalent arguments alike and exempt task orchestration and ask_user', () => {
  assert.equal(LOOP_NOTICE_AT, 3);
  assert.equal(LOOP_BLOCK_AT, 4);
  assert.equal(
    toolCallSignature('read', { path: 'a', offset: 1 }),
    toolCallSignature('read', { offset: 1, path: 'a' }),
  );
  assert.notEqual(
    toolCallSignature('read', { path: 'a', offset: 1 }),
    toolCallSignature('read', { path: 'a', offset: 2 }),
  );
  assert.notEqual(toolCallSignature('read', { path: 'a' }), toolCallSignature('grep', { path: 'a' }));
  assert.notEqual(
    toolCallSignature('web_search', { query: 'a' }),
    toolCallSignature('web_search', { query: 'b' }),
  );
  assert.notEqual(toolResultDigest('same', true), toolResultDigest('same', false));
  assert.notEqual(toolResultDigest('one'), toolResultDigest('two'));
  assert.equal(isToolRoundExempt('task_schedule_new'), true);
  assert.equal(isToolRoundExempt('task_create'), true);
  assert.equal(isToolRoundExempt('ask_user'), true);
  assert.equal(isToolRoundExempt('web_search'), false);
});

test('different searches and new content continue without reminders', () => {
  const guard = new AssistantToolLoopGuard();
  for (let i = 0; i < 7; i++) {
    assert.equal(
      round(guard, 'web_search', { query: 'q' + i, page: i }, 'result-' + i, 'search-' + i),
      undefined,
    );
    assert.equal(guard.reminder(), undefined);
  }
  const paged = new AssistantToolLoopGuard();
  for (let i = 0; i < 5; i++) {
    assert.equal(round(paged, 'read', { path: 'feed.txt' }, 'content-' + i, 'page-' + i), undefined);
    assert.equal(paged.reminder(), undefined, 'new content for the same call is progress');
  }
});

test('parallel calls in one round count together and only the looping call is blocked', () => {
  const guard = new AssistantToolLoopGuard();
  for (let i = 1; i <= 4; i++) {
    guard.noteRequest();
    assert.equal(guard.checkToolCall('read', { path: 'same.txt' }, `same-${i}`), undefined);
    assert.equal(guard.checkToolCall('grep', { pattern: 'p' + i }, `other-${i}`), undefined);
    guard.observeToolResult(`same-${i}`, 'same');
    guard.observeToolResult(`other-${i}`, 'other-' + i);
  }
  assert.equal(guard.reminder(), undefined, 'a changing parallel call is progress');
  guard.reset();

  for (let i = 1; i <= 4; i++) {
    assert.equal(round(guard, 'read', { path: 'loop.txt' }, 'same', `loop-${i}`), undefined);
  }
  assert.equal(guard.reminder(), LOOP_LIMIT_TEXT);
  guard.noteRequest();
  assert.deepEqual(guard.checkToolCall('read', { path: 'loop.txt' }, 'blocked'), {
    reason: LOOP_BLOCKED_TEXT,
    terminate: false,
  });
  guard.noteRequest();
  assert.deepEqual(guard.checkToolCall('read', { path: 'loop.txt' }, 'blocked-again'), {
    reason: LOOP_BLOCKED_TEXT,
    terminate: true,
  });
});

test('repeated no-progress calls warn in order and reset for a new user message', () => {
  const guard = new AssistantToolLoopGuard();
  assert.equal(round(guard, 'read', { path: 'a' }, 'same', 'a1'), undefined);
  assert.equal(guard.reminder(), undefined);
  assert.equal(round(guard, 'read', { path: 'a' }, 'same', 'a2'), undefined);
  assert.equal(guard.reminder(), undefined);
  assert.equal(round(guard, 'read', { path: 'a' }, 'same', 'a3'), undefined);
  assert.equal(guard.reminder(), LOOP_NOTICE_TEXT);
  assert.equal(guard.reminder(), LOOP_NOTICE_TEXT, 'a failed request may retry the same state');
  assert.equal(round(guard, 'read', { path: 'a' }, 'same', 'a4'), undefined);
  assert.equal(guard.reminder(), LOOP_LIMIT_TEXT);
  guard.noteRequest();
  assert.deepEqual(guard.checkToolCall('read', { path: 'a' }, 'a5'), {
    reason: LOOP_BLOCKED_TEXT,
    terminate: false,
  });
  assert.equal(guard.reminder(), undefined);
  guard.noteRequest();
  assert.deepEqual(guard.checkToolCall('read', { path: 'a' }, 'a6'), {
    reason: LOOP_BLOCKED_TEXT,
    terminate: true,
  });

  guard.reset();
  assert.equal(guard.reminder(), undefined);
  assert.equal(round(guard, 'read', { path: 'a' }, 'same', 'fresh'), undefined);
  assert.equal(guard.reminder(), undefined);
});

test('task tools, task sessions and ask_user are exempt from loop protection', () => {
  const guard = new AssistantToolLoopGuard();
  for (let i = 0; i < 6; i++) {
    assert.equal(round(guard, 'task_inspect', { taskId: 't' }, 'same', 'task-' + i), undefined);
    assert.equal(round(guard, 'ask_user', { question: '继续？' }, '继续', 'ask-' + i), undefined);
    assert.equal(guard.reminder(), undefined);
  }
  guard.noteRequest();
  assert.equal(guard.checkToolCall('task_review', { taskId: 't' }, 'review'), undefined);
  assert.equal(guard.checkToolCall('ask_user', { question: '继续？' }, 'ask'), undefined);
});
