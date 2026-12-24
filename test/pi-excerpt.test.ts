import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerChoices,
  canQuoteChat,
  conversationChoices,
  excerptDraft,
} from '../src/pi/renderer/conversation-excerpt';
import { displayMessage } from '../src/pi/engine-history';
import type { Message, Session } from '../src/pi/shared';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    kind: 'chat',
    title: '会话',
    workspace: '/w',
    created: 1,
    updated: 1,
    model: 'm',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...overrides,
  };
}

function assistant(overrides: Partial<Message> = {}): Message {
  return {
    id: 'a',
    role: 'assistant',
    text: '完成答复',
    at: 1,
    finalAnswer: true,
    ...overrides,
  };
}

test('canQuoteChat only allows standalone idle chats', () => {
  assert.equal(canQuoteChat(session()), true);
  for (const overrides of [
    { kind: 'task' as const },
    { kind: 'assistant' as const },
    { archived: true },
    { managed: true },
    { isChild: true },
    { parentId: 'p' },
    { taskId: 't' },
    { takeover: true },
    { status: 'running' as const },
    { status: 'interrupted' as const },
  ])
    assert.equal(canQuoteChat(session(overrides)), false, JSON.stringify(overrides));
});

test('conversationChoices scopes, filters and ranks sources', () => {
  const current = session({ id: 'cur', lastReplyId: 'r0', updated: 10 });
  const sessions: Session[] = [
    current,
    session({ id: 'same', title: '周报整理', workspace: '/w', updated: 5, lastReplyId: 'r1' }),
    session({ id: 'other', title: '周报', workspace: '/other', updated: 99, lastReplyId: 'r1' }),
    session({ id: 'noReply', title: '周报', workspace: '/w', updated: 99 }),
    session({
      id: 'busy',
      title: '周报',
      workspace: '/w',
      updated: 99,
      lastReplyId: 'r1',
      status: 'running',
    }),
  ];
  assert.deepEqual(
    conversationChoices(current, sessions, '').map((s) => s.id),
    ['same'],
  );
  assert.deepEqual(
    conversationChoices(current, sessions, '周报').map((s) => s.id),
    ['same'],
  );
  assert.deepEqual(conversationChoices(current, sessions, '不存在'), []);
  assert.deepEqual(conversationChoices(session({ id: 'cur', status: 'running' }), sessions, ''), []);

  const tempA = session({ id: 'tempA', workspace: '/a', temporary: true, lastReplyId: 'r', updated: 2 });
  const tempB = session({ id: 'tempB', workspace: '/b', temporary: true, lastReplyId: 'r', updated: 3 });
  const tempC = session({ id: 'tempC', workspace: '/c', lastReplyId: 'r', updated: 4 });
  assert.deepEqual(
    conversationChoices(tempA, [tempA, tempB, tempC], '').map((s) => s.id),
    ['tempB'],
  );
});

test('conversationChoices matches title case-insensitively and caps at 6 by updated desc', () => {
  const current = session({ id: 'cur' });
  const others = Array.from({ length: 8 }, (_, i) =>
    session({ id: 's' + i, title: `Report ${i}`, workspace: '/w', lastReplyId: 'r', updated: i }),
  );
  assert.deepEqual(
    conversationChoices(current, [current, ...others], 'report').map((s) => s.id),
    ['s7', 's6', 's5', 's4', 's3', 's2'],
  );
  assert.deepEqual(
    conversationChoices(current, [current, ...others], 'REPORT 1').map((s) => s.id),
    ['s1'],
  );
});

test('answerChoices keeps only completed final assistant answers newest first', () => {
  const messages: Message[] = [
    assistant({ id: 'ok1', at: 1 }),
    assistant({ id: 'user', role: 'user', at: 2 }),
    assistant({ id: 'tool', role: 'tool', at: 3 }),
    assistant({ id: 'notFinal', finalAnswer: undefined, at: 4 }),
    assistant({ id: 'running', running: true, at: 5 }),
    assistant({ id: 'error', error: true, at: 6 }),
    assistant({ id: 'empty', text: '   ', at: 7 }),
    assistant({ id: 'ok2', at: 8 }),
  ];
  assert.deepEqual(
    answerChoices(messages).map((m) => m.id),
    ['ok2', 'ok1'],
  );
  const many = Array.from({ length: 25 }, (_, i) => assistant({ id: 'a' + i, at: i }));
  const chosen = answerChoices(many);
  assert.equal(chosen.length, 20);
  assert.equal(chosen[0].id, 'a24');
  assert.equal(chosen[19].id, 'a5');
});

test('excerptDraft quotes as markdown with bounded title and plain text', () => {
  const draft = excerptDraft('周报整理', '第一行\n\n第二行');
  assert.match(draft, />\s*引用对话：周报整理（仅作资料）/);
  assert.match(draft, /> 第一行/);
  assert.match(draft, /> 第二行/);
  assert.match(draft, /\n>\n/);
  assert.ok(draft.split('\n').filter((l) => l && !l.startsWith('>')).length === 0);

  const longTitle = '标'.repeat(200);
  const titled = excerptDraft(longTitle, '正文');
  const heading = titled.split('\n')[0];
  assert.ok(Array.from(heading).length <= 82, 'heading stays within quote prefix + 80');
  const titlePart = heading.slice(heading.indexOf('引用对话：'), heading.indexOf('（仅作资料）') + 6);
  assert.ok(Array.from(titlePart).length <= 80);
  assert.ok(titlePart.includes('（仅作资料）'));

  assert.match(excerptDraft('  ', '正文'), /引用对话：未命名对话（仅作资料）/);
  assert.match(excerptDraft('标题\n换行', '正文'), /> 引用对话：标题 换行（仅作资料）/);
});

test('excerptDraft truncates by 3000 Unicode code points and says so', () => {
  const emoji = '😀';
  const exact = excerptDraft('t', emoji.repeat(3000));
  assert.ok(exact.includes(emoji.repeat(3000)));
  assert.ok(!exact.includes('已截断'));

  const over = excerptDraft('t', emoji.repeat(3001) + '尾巴');
  assert.ok(over.includes(emoji.repeat(3000)));
  assert.ok(!over.includes(emoji.repeat(3001)));
  assert.ok(!over.includes('尾巴'));
  assert.ok(!over.includes('\uFFFD'));
  assert.match(over, /超过 3000 Unicode 字符/);
  assert.match(over, /已截断/);
});

test('excerptDraft only carries the answer text, no metadata', () => {
  const draft = excerptDraft('标题', '答案正文');
  assert.ok(draft.includes('答案正文'));
  assert.ok(!draft.includes('[图片]'));
  assert.ok(!draft.includes('callId'));
});

test('displayMessage marks finalAnswer only when original stopReason is stop', () => {
  const entry = (stopReason: string | undefined, overrides: Record<string, unknown> = {}) =>
    displayMessage({
      id: 'm1',
      parentId: null,
      timestamp: 100,
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '答复' }],
        timestamp: 100,
        ...(stopReason ? { stopReason } : {}),
        ...overrides,
      },
    } as never);

  const stop = entry('stop');
  assert.equal(stop?.role, 'assistant');
  assert.equal(stop?.finalAnswer, true);
  assert.equal(stop?.error, false);

  for (const reason of ['aborted', 'error', 'length', 'toolUse', undefined]) {
    const message = entry(reason);
    if (reason === 'error' || reason === 'length') {
      assert.equal(message?.error, true);
    } else {
      assert.ok(message, 'message still displayed for ' + reason);
      assert.equal(message?.error, false);
    }
    assert.notEqual(message?.finalAnswer, true, 'no finalAnswer for ' + reason);
  }

  const user = displayMessage({
    id: 'u1',
    parentId: null,
    timestamp: 100,
    type: 'message',
    message: { role: 'user', content: '问', timestamp: 100 },
  } as never);
  assert.notEqual(user?.finalAnswer, true);
  assert.equal(entry('stop', { content: [] }), undefined);
});
