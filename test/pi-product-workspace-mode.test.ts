import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session, Snapshot } from '../src/pi/shared';
import {
  boardItemId,
  boardMountKey,
  enterableWorkSessions,
  isAssistantOwnedSession,
  isTaskProgressEntry,
  isUserOwnedTakeover,
  modeLabels,
  nextBoardRequest,
  parseSavedProductMode,
  personalEntryLabels,
  resolveInitialMode,
  resolveWorkSession,
  scopeProductSnapshot,
  scopeSnapshot,
  selectionAllowed,
  workHiddenSessionIds,
} from '../src/pi/renderer/product-workspace-mode';

const session = (patch: Partial<Session> & { id: string }): Session =>
  ({
    kind: 'chat',
    title: patch.id,
    workspace: '/work/project',
    created: 0,
    updated: 0,
    model: 'model',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...patch,
  }) as Session;

const snapshot = (patch: Partial<Snapshot>): Snapshot =>
  ({ sessions: [], tasks: [], settings: {} as Snapshot['settings'], ...patch }) as Snapshot;

const ids = (source: Snapshot | undefined) => (source?.sessions ?? []).map((item) => item.id);

test('the visible labels are the exact product names', () => {
  assert.equal(modeLabels.work, 'Work Agent');
  assert.equal(modeLabels.personal, 'Personal Agent');
  assert.equal(personalEntryLabels.chat, '主对话');
  assert.equal(personalEntryLabels.board, '任务面板');
});

test('only the progress entry is redirected, other prompts stay drafts', () => {
  const progress =
    '请查询并汇总当前任务的进展，包括需要我处理、进行中、接下来和已完成的事项。只读查询，不要新建或修改任务。';
  assert.equal(isTaskProgressEntry(progress), true);
  assert.equal(isTaskProgressEntry('请帮我安排一个周期任务。先和我确认要做什么、多久一次、几点执行。'), false);
  assert.equal(isTaskProgressEntry('我想做一个简单实用的小工具。请先和我确认用途与使用方式。'), false);
  assert.equal(isTaskProgressEntry(''), false);
});

test('a root session the user took back is theirs, its own task children are not', () => {
  assert.equal(isAssistantOwnedSession(session({ id: 'plain' })), false);
  assert.equal(isAssistantOwnedSession(session({ id: 'assistant', kind: 'assistant' })), true);
  assert.equal(isAssistantOwnedSession(session({ id: 'task', kind: 'task' })), true);
  assert.equal(isAssistantOwnedSession(session({ id: 'linked', taskId: 't1' })), true);
  assert.equal(isAssistantOwnedSession(session({ id: 'managed', managed: true })), true);
  assert.equal(isAssistantOwnedSession(session({ id: 'delegated', delegationRoot: '/root' })), true);
  // Taken back at the root: it belongs to the user's Work list.
  const takeover = session({ id: 'takeover', taskId: 't1', takeover: true });
  assert.equal(isUserOwnedTakeover(takeover), true);
  assert.equal(isAssistantOwnedSession(takeover), false);
  // A task child or a fork of it is still assistant work.
  assert.equal(
    isAssistantOwnedSession(session({ id: 'run', taskId: 't1', takeover: true, isChild: true, parentId: 'takeover' })),
    true,
  );
  assert.equal(
    isAssistantOwnedSession(session({ id: 'fork', taskId: 't1', takeover: true, parentId: 'takeover' })),
    true,
  );
  assert.equal(isUserOwnedTakeover(session({ id: 'no-task', takeover: true })), false);
});

test('hidden ids include forks and children of assistant-owned sessions', () => {
  const sessions = [
    session({ id: 'assistant', kind: 'assistant' }),
    session({ id: 'child', isChild: true, parentId: 'assistant' }),
    session({ id: 'grandchild', isChild: true, parentId: 'child' }),
    session({ id: 'fork', parentId: 'assistant' }),
    session({ id: 'plain' }),
  ];
  const hidden = workHiddenSessionIds(sessions);
  assert.deepEqual([...hidden].sort(), ['assistant', 'child', 'fork', 'grandchild']);
});

test('Work exposes only the approved project execution root and keeps its private descendants hidden', () => {
  const source = snapshot({
    assistantId: 'owner',
    workExecutions: [{ ownerId: 'owner', sessionId: 'development', taskId: 'dev-task', token: 'link' }],
    sessions: [
      session({ id: 'owner', kind: 'assistant' }),
      session({ id: 'development', kind: 'task', taskId: 'dev-task', managed: true }),
      session({ id: 'child', isChild: true, parentId: 'development' }),
      session({ id: 'nested', parentId: 'child' }),
      session({ id: 'fork', parentId: 'development' }),
      session({ id: 'private', kind: 'task', taskId: 'internal-task', managed: true }),
      session({ id: 'login' }),
    ],
  });

  assert.deepEqual(ids(scopeSnapshot(source, 'work')), ['development', 'login']);
  assert.deepEqual(ids(scopeSnapshot({ ...source, workExecutions: [] }, 'work')), ['login']);
  assert.deepEqual(scopeSnapshot(source, 'work')?.tasks, []);
});

test('work keeps a taken-over root session and still hides its assistant children', () => {
  const source = snapshot({
    assistantId: 'assistant',
    sessions: [
      session({ id: 'assistant', kind: 'assistant' }),
      session({ id: 'takeover', taskId: 't1', takeover: true }),
      session({ id: 'run', taskId: 't1', isChild: true, parentId: 'takeover' }),
      session({ id: 'fork', parentId: 'takeover' }),
      session({ id: 'plain' }),
    ],
    tasks: [{ id: 't1' } as Snapshot['tasks'][number]],
    matters: [{ id: 'm1' } as NonNullable<Snapshot['matters']>[number]],
  });
  assert.deepEqual([...workHiddenSessionIds(source.sessions)].sort(), ['assistant', 'run']);
  const work = scopeSnapshot(source, 'work')!;
  assert.deepEqual(ids(work), ['takeover', 'fork', 'plain']);
  assert.equal(work.assistantId, undefined);
  assert.deepEqual(work.tasks, []);
  assert.deepEqual(work.matters, []);
});

test('work scope drops assistant sessions, tasks, matters and their queue entries', () => {
  const source = snapshot({
    assistantId: 'assistant',
    sessions: [
      session({ id: 'assistant', kind: 'assistant' }),
      session({ id: 'task', kind: 'task', taskId: 't1' }),
      session({ id: 'run', isChild: true, parentId: 'task' }),
      session({ id: 'plain' }),
      session({ id: 'other' }),
    ],
    tasks: [{ id: 't1' } as Snapshot['tasks'][number]],
    matters: [{ id: 'm1' } as NonNullable<Snapshot['matters']>[number]],
    terminalTasks: [
      { sessionId: 'task', sessionTitle: 'task', messageId: 'm', command: 'ls', startedAt: 0, state: 'running' },
      { sessionId: 'plain', sessionTitle: 'plain', messageId: 'm', command: 'ls', startedAt: 0, state: 'running' },
    ],
    chatSchedules: [
      { sessionId: 'task', enabled: true } as NonNullable<Snapshot['chatSchedules']>[number],
      { sessionId: 'plain', enabled: true } as NonNullable<Snapshot['chatSchedules']>[number],
    ],
  });
  const work = scopeSnapshot(source, 'work')!;
  assert.deepEqual(ids(work), ['plain', 'other']);
  assert.equal(work.assistantId, undefined);
  assert.deepEqual(work.tasks, []);
  assert.deepEqual(work.matters, []);
  assert.deepEqual(work.terminalTasks?.map((task) => task.sessionId), ['plain']);
  assert.deepEqual(work.chatSchedules?.map((rule) => rule.sessionId), ['plain']);
  assert.equal(scopeSnapshot(source, 'personal'), source);
});

test('work scope keeps the same object when nothing belongs to the assistant', () => {
  const source = snapshot({ sessions: [session({ id: 'plain' })] });
  assert.equal(scopeSnapshot(source, 'work'), source);
  assert.equal(scopeSnapshot(undefined, 'work'), undefined);
});

test('selection never crosses a mode and unknown ids stay selectable', () => {
  const workIds = new Set(['plain']);
  assert.equal(
    selectionAllowed({ mode: 'work', id: 'plain', known: true, workIds, assistantId: 'assistant' }),
    true,
  );
  assert.equal(
    selectionAllowed({ mode: 'work', id: 'assistant', known: true, workIds, assistantId: 'assistant' }),
    false,
  );
  assert.equal(
    selectionAllowed({ mode: 'work', id: 'copy', known: true, workIds, assistantId: 'assistant' }),
    false,
  );
  assert.equal(
    selectionAllowed({ mode: 'work', id: 'fresh', known: false, workIds, assistantId: 'assistant' }),
    true,
  );
  assert.equal(
    selectionAllowed({ mode: 'personal', id: 'assistant', known: true, workIds, assistantId: 'assistant' }),
    true,
  );
  assert.equal(
    selectionAllowed({ mode: 'personal', id: 'plain', known: true, workIds, assistantId: 'assistant' }),
    false,
  );
  assert.equal(
    selectionAllowed({ mode: 'personal', id: 'old-assistant', known: true, workIds, assistantId: 'assistant' }),
    false,
  );
});

test('the first mode honours a saved choice, the startup view and a disabled assistant', () => {
  assert.equal(resolveInitialMode({ startupView: 'assistant', assistantEnabled: true }), 'personal');
  assert.equal(resolveInitialMode({ startupView: 'last', assistantEnabled: true }), 'work');
  assert.equal(
    resolveInitialMode({ saved: 'work', startupView: 'assistant', assistantEnabled: true }),
    'work',
  );
  assert.equal(
    resolveInitialMode({ saved: 'personal', startupView: 'new', assistantEnabled: true }),
    'personal',
  );
  assert.equal(
    resolveInitialMode({ saved: 'personal', startupView: 'assistant', assistantEnabled: false }),
    'work',
  );
});

test('work returns to the requested or last valid ordinary session', () => {
  const sessions = [
    session({ id: 'archived', archived: true }),
    session({ id: 'plain' }),
    session({ id: 'other' }),
  ];
  assert.equal(resolveWorkSession(sessions, { requested: 'other', last: 'plain' }), 'other');
  assert.equal(resolveWorkSession(sessions, { requested: 'missing', last: 'plain' }), 'plain');
  assert.equal(resolveWorkSession(sessions, { last: 'missing' }), 'plain');
  assert.equal(resolveWorkSession([], { last: 'plain' }), undefined);
});

test('Work restores an eligible session by ID even after reordering, and ignores a withdrawn selection', () => {
  const old = session({ id: 'old', temporary: true, status: 'running' });
  const recent = session({ id: 'recent', temporary: true, model: '' });
  const project = session({ id: 'project' });
  const visible = (sessions: Session[]) => scopeProductSnapshot(snapshot({ sessions }), 'work')!.sessions;
  assert.equal(resolveWorkSession(visible([old, project, recent]), { last: recent.id }), recent.id);
  assert.equal(resolveWorkSession(visible([recent, old, project]), { requested: project.id, last: recent.id }), project.id);
  for (const change of [{ archived: true }, { privateAssignmentHistory: true }, { managed: true }] as const) {
    const remaining = visible([{ ...recent, ...change }, old, project]);
    assert.equal(resolveWorkSession(remaining, { last: recent.id }), old.id);
    assert.equal(resolveWorkSession(remaining, { requested: recent.id, last: project.id }), project.id);
  }
});

test('work can enter a taken-over root session, and only a non-archived one', () => {
  const takeover = session({ id: 'takeover', kind: 'task', taskId: 't1', takeover: true });
  assert.equal(resolveWorkSession([takeover], {}), 'takeover');
  assert.equal(resolveWorkSession([{ ...takeover, id: 'gone', archived: true }], {}), undefined);
  const mixed = [session({ id: 'archived', archived: true }), session({ id: 'plain' }), takeover];
  assert.equal(resolveWorkSession(mixed, {}), 'plain');
});

test('archived sessions are never enterable, so an archive-only work scope is empty', () => {
  const archived = [
    session({ id: 'archived', archived: true }),
    session({ id: 'archived-takeover', taskId: 't1', takeover: true, archived: true }),
  ];
  assert.deepEqual(enterableWorkSessions(archived), []);
  assert.deepEqual(enterableWorkSessions([]), []);
  assert.deepEqual(
    enterableWorkSessions([...archived, session({ id: 'plain' })]).map((item) => item.id),
    ['plain'],
  );
});

test('board request numbers are monotonic, even after the entry was cleared', () => {
  assert.equal(nextBoardRequest(undefined), 1);
  assert.equal(nextBoardRequest(1), 2);
  assert.equal(nextBoardRequest(2), 3);
  // A cleared entry keeps the counter, so the next press is still a new request.
  assert.equal(nextBoardRequest(3), 4);
});

test('the panel remounts on a new owner or a new epoch', () => {
  assert.equal(boardMountKey('owner', 0), 'owner:0');
  assert.equal(boardMountKey('owner', 0), boardMountKey('owner', 0));
  assert.notEqual(boardMountKey('owner', 1), boardMountKey('owner', 0));
  assert.notEqual(boardMountKey('other', 0), boardMountKey('owner', 0));
  assert.equal(boardMountKey(undefined, 3), ':3');
});

test('a board item is keyed by its matter when the task has one', () => {
  assert.equal(boardItemId({ id: 't1', matterId: 'm1' }), 'm1');
  assert.equal(boardItemId({ id: 't1' }), 't1');
  assert.equal(boardItemId({ id: 't1', matterId: '' }), 't1');
});

test('only a well-formed saved record is restored', () => {
  assert.deepEqual(parseSavedProductMode(null), {});
  assert.deepEqual(parseSavedProductMode('personal'), {});
  assert.deepEqual(parseSavedProductMode({ mode: 'other', page: 'chat', workSession: 3 }), {
    page: 'chat',
  });
  assert.deepEqual(
    parseSavedProductMode({ mode: 'personal', page: 'board', workSession: 'plain' }),
    { mode: 'personal', page: 'board', workSession: 'plain' },
  );
});

test('fresh Personal landing does not override explicit start choices or existing Work data', () => {
  assert.equal(resolveInitialMode({ assistantEnabled: true }), 'personal');
  assert.equal(resolveInitialMode({ assistantEnabled: true, hasPreviousWork: true }), 'work');
  assert.equal(resolveInitialMode({ assistantEnabled: true, startupView: 'new' }), 'work');
  assert.equal(resolveInitialMode({ assistantEnabled: true, saved: 'work' }), 'work');
  assert.equal(resolveInitialMode({ assistantEnabled: false }), 'work');
  assert.equal(resolveInitialMode({ assistantEnabled: true, startupView: 'assistant', hasPreviousWork: true }), 'personal');
});
