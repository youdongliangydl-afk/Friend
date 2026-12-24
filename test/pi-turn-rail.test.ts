import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, Session } from '../src/pi/shared';
import {
  isTurnQuestion,
  loadTurnMarks,
  previewTurn,
  pruneTurnMarks,
  saveTurnMarks,
  supportsTurnPreviews,
  TURN_MARKS,
} from '../src/pi/renderer/turn-preview';

const epoch = 1_800_000_000_000;
const row = (id: string, role: Message['role'], text = '', extra: Partial<Message> = {}): Message => ({
  id,
  role,
  text,
  at: epoch,
  ...extra,
});
function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    kind: 'chat',
    title: '测试',
    workspace: '/workspace',
    created: epoch,
    updated: epoch,
    model: 'fixture',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...patch,
  };
}
const view = (messages: Message[], status: Session['status'] = 'idle', delta = '') => ({
  messages,
  delta,
  session: session('chat', { status }),
});

test('turn previews select the actual latest assistant excerpt and only distinct applied files', () => {
  const messages: Message[] = [
    row('initial', 'assistant', '不属于任何用户轮次'),
    row('q1', 'user', '请检查报告'),
    row('a1', 'assistant', '开始检查'),
    row('read', 'tool', 'TOOL_RAW_READ', { file: 'read.txt', tool: 'read' }),
    row('w1', 'tool', 'TOOL_RAW_WRITE', { file: 'report.txt', applied: true, after: 'PRIVATE_CONTENT' }),
    row('w2', 'tool', '', { file: 'report.txt', applied: true, outcome: 'ok' }),
    row('w3', 'tool', '', { file: 'sub/notes.md', applied: true }),
    row('error', 'tool', '', { file: 'failed.txt', applied: true, error: true }),
    row('running', 'tool', '', { file: 'working.txt', applied: true, running: true }),
    row('rejected', 'tool', '', { file: 'rejected.txt', applied: true, outcome: 'rejected' }),
    row('uncertain', 'tool', '', { file: 'uncertain.txt', applied: true, outcome: 'unknown' }),
    row('retry', 'assistant', 'UPSTREAM_FAILURE', { error: true }),
    row('a2', 'assistant', '已核对 **报告** 和 [记录](https://example.test)。'),
    row('q2', 'user', '查看第二轮'),
    row('a3', 'assistant', '这一轮没有文件变更。'),
  ];
  assert.deepEqual(previewTurn(view(messages), 'q1'), {
    question: '请检查报告',
    at: epoch,
    reply: '已核对 报告 和 记录。',
    status: undefined,
    files: ['report.txt', 'sub/notes.md'],
  });
  assert.deepEqual(previewTurn(view(messages), 'q2'), {
    question: '查看第二轮',
    at: epoch,
    reply: '这一轮没有文件变更。',
    status: undefined,
    files: [],
  });
  assert.equal(previewTurn(view(messages), 'read'), undefined);
  assert.equal(previewTurn(view(messages), 'missing'), undefined);
});

test('stream text belongs only to the latest real turn and disappears on completion', () => {
  const history = [
    row('q1', 'user', '前一轮'),
    row('a1', 'assistant', '上次已完成'),
    row('q2', 'user', '第二轮'),
  ];
  assert.equal(previewTurn(view(history, 'running', '我正在处理'), 'q1')?.reply, '上次已完成');
  assert.equal(previewTurn(view(history, 'running', '我正在处理'), 'q1')?.status, undefined);
  assert.equal(previewTurn(view(history, 'running', '我正在处理'), 'q2')?.reply, '我正在处理');
  assert.equal(previewTurn(view(history, 'running', '我正在处理'), 'q2')?.status, 'replying');
  const onlyTool = [...history, row('tool', 'tool', 'PRIVATE', { running: true })];
  assert.equal(previewTurn(view(onlyTool, 'waiting'), 'q2')?.reply, '');
  assert.equal(previewTurn(view(onlyTool, 'waiting'), 'q2')?.status, 'replying');
  const error = [...history, row('fail', 'assistant', 'UNSAFE_ERROR_PAYLOAD', { error: true })];
  assert.equal(previewTurn(view(error, 'failed'), 'q2')?.reply, '');
  assert.equal(previewTurn(view(error, 'failed'), 'q2')?.status, 'interrupted');
  const complete = [...history, row('a2', 'assistant', '本次完成')];
  assert.equal(previewTurn(view(complete), 'q2')?.reply, '本次完成');
  assert.equal(previewTurn(view(complete), 'q2')?.status, undefined);
});

test('background and even invisible user messages delimit receipts and response text', () => {
  const messages = [
    row('q', 'user', '问题'),
    row('bg', 'tool', '后台执行原文', { backgroundStart: epoch + 1, file: 'background.txt', applied: true }),
    row('bg-reply', 'assistant', '后台通知'),
    row('q2', 'user', '新问题'),
    row('empty-user', 'user'),
    row('unrelated', 'assistant', '属于空的用户消息'),
  ];
  assert.equal(previewTurn(view(messages, 'running', '另一个执行'), 'q')?.reply, '');
  assert.deepEqual(previewTurn(view(messages), 'q')?.files, []);
  assert.equal(previewTurn(view(messages, 'running', '另一个执行'), 'q2')?.reply, '');
  assert.equal(isTurnQuestion(messages[4]), false);
});

test('material-only turns and very long Unicode answers use bounded human-readable excerpts', () => {
  const messages = [
    row('file-only', 'user', '', { materials: [{ name: 'notes.pdf', text: 'PRIVATE_MATERIAL' }] }),
    row('answer', 'assistant', '🌲'.repeat(4000)),
  ];
  assert.equal(isTurnQuestion(messages[0]), true);
  const preview = previewTurn(view(messages), 'file-only');
  assert.equal(preview?.question, '附件 · notes.pdf');
  assert.equal(preview?.reply, '🌲'.repeat(300) + '…');
  assert.ok(!JSON.stringify(preview).includes('PRIVATE_MATERIAL'));
});

function memoryStore() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

test('marks persist only session and message identities, survive archive and isolate forks', () => {
  const storage = memoryStore();
  const original = session('original');
  const fork = session('fork', { parentId: original.id });
  saveTurnMarks(storage, original.id, new Set(['user1', 'user2']));
  assert.deepEqual(loadTurnMarks(storage, fork.id), new Set());
  saveTurnMarks(storage, fork.id, new Set(['user1']));
  assert.deepEqual(loadTurnMarks(storage, original.id), new Set(['user1', 'user2']));
  assert.deepEqual(JSON.parse(storage.getItem(TURN_MARKS)!), {
    original: ['user1', 'user2'],
    fork: ['user1'],
  });
  pruneTurnMarks(storage, [{ ...original, archived: true }, fork]);
  assert.deepEqual(loadTurnMarks(storage, original.id), new Set(['user1', 'user2']));
  pruneTurnMarks(storage, [fork]);
  assert.deepEqual(loadTurnMarks(storage, original.id), new Set());
  assert.deepEqual(loadTurnMarks(storage, fork.id), new Set(['user1']));
  saveTurnMarks(storage, fork.id, new Set());
  assert.equal(storage.getItem(TURN_MARKS), null);
});

test('cache pruning uses a complete session membership, skips other kinds and accepts archived chats', () => {
  const storage = memoryStore();
  storage.setItem('unrelated-cache', 'keep me');
  for (const id of ['ordinary-open', 'ordinary-closed', 'assistant', 'task', 'removed'])
    saveTurnMarks(storage, id, new Set(['question']));
  const sessions = [
    session('ordinary-open'),
    session('ordinary-closed', { archived: true }),
    session('assistant', { kind: 'assistant' }),
    session('task', { kind: 'chat', taskId: 'task-id' }),
  ];
  assert.deepEqual(sessions.map(supportsTurnPreviews), [true, true, false, false]);
  pruneTurnMarks(storage, sessions);
  assert.deepEqual(JSON.parse(storage.getItem(TURN_MARKS)!), {
    'ordinary-open': ['question'],
    'ordinary-closed': ['question'],
  });
  assert.equal(storage.getItem('unrelated-cache'), 'keep me');
  storage.setItem(TURN_MARKS, '{malformed');
  assert.deepEqual(loadTurnMarks(storage, 'ordinary-open'), new Set());
  saveTurnMarks(storage, 'ordinary-open', new Set(['question']));
  assert.deepEqual(JSON.parse(storage.getItem(TURN_MARKS)!), { 'ordinary-open': ['question'] });
});
