import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLocalProgress, type ProgressRow } from '../src/pi/local-progress';
import type { Session, Snapshot, Task } from '../src/pi/shared';

const A = '/work/project-a';
const B = '/work/project-b';
const NESTED = '/work/project-a/nested';
const EXCLUDED_SESSION = 'excluded-session';
const policy = { projects: [A, B], excluded: [EXCLUDED_SESSION] };

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    kind: 'chat',
    title: '会话',
    workspace: A,
    created: 100,
    updated: 150,
    model: 'model',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    temporary: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    matterId: 'm1',
    delegationId: 'd1',
    topic: '主题',
    title: '任务标题',
    goal: '目标',
    sessionId: 's1',
    workspace: A,
    status: 'running',
    summary: '',
    created: 100,
    updated: 200,
    takeover: false,
    pending: [],
    files: [],
    runs: [],
    ...overrides,
  };
}

function makeRun(overrides: Partial<Task['runs'][number]> = {}): Task['runs'][number] {
  return {
    id: 'run-1',
    at: 110,
    status: 'running',
    summary: '',
    sessionId: 's1',
    ...overrides,
  };
}

function makeFile(overrides: Partial<Task['files'][number]> = {}): Task['files'][number] {
  return {
    path: 'out/report.md',
    sessionId: 's1',
    at: 120,
    version: 'v1',
    runId: 'run-1',
    snapshotAvailable: true,
    ...overrides,
  };
}

function snap(tasks: Task[], sessions: Session[]): Pick<Snapshot, 'tasks' | 'sessions'> {
  return { tasks, sessions };
}

function pair(taskOverrides: Partial<Task> = {}, sessionOverrides: Partial<Session> = {}) {
  const task = makeTask(taskOverrides);
  const session = makeSession({
    id: task.sessionId,
    kind: 'task',
    taskId: task.id,
    managed: true,
    workspace: task.workspace,
    ...sessionOverrides,
  });
  return { task, session };
}

function single(rows: ProgressRow[]): ProgressRow {
  assert.equal(rows.length, 1);
  return rows[0];
}

function managedRow(taskOverrides: Partial<Task> = {}, sessionOverrides: Partial<Session> = {}): ProgressRow {
  const { task, session } = pair(taskOverrides, sessionOverrides);
  return single(buildLocalProgress(snap([task], [session]), policy));
}

test('托管事项只暴露真正互相绑定的任务，已完成任务仍可查', () => {
  const running = pair(
    { id: 't-run', sessionId: 's-run', title: '运行中任务', status: 'running', updated: 300 },
    { id: 's-run', status: 'running', updated: 400 },
  );
  const done = pair(
    {
      id: 't-done',
      sessionId: 's-done',
      title: '已完成任务',
      status: 'done',
      updated: 500,
      runs: [makeRun({ id: 'run-done', sessionId: 's-done', status: 'done' })],
    },
    { id: 's-done', status: 'idle', updated: 600 },
  );

  const rows = buildLocalProgress(snap([running.task, done.task], [running.session, done.session]), policy);
  assert.deepEqual(rows.map((row) => row.id), ['s-run', 's-done']);
  const finished = rows.find((row) => row.id === 's-done')!;
  assert.equal(finished.sessionId, 's-done');
  assert.equal(finished.taskId, 't-done');
  assert.equal(finished.title, '已完成任务');
  assert.equal(finished.group, 'finished');
  assert.equal(finished.statusLabel, '已完成');
  assert.equal(finished.relation, 'managed');
  assert.equal(finished.owner, '助理托管');
  assert.equal(finished.updated, 500);
  assert.deepEqual(finished.files, []);
  assert.equal(rows.find((row) => row.id === 's-run')!.group, 'working');
});

test('owner 不匹配、归档、子会话、排除路径与接管/取消均不冒充托管', () => {
  const cases = [
    // task.sessionId does not match the session id
    pair({ id: 't-mismatch', sessionId: 's-owner' }, { id: 's-other', taskId: 't-mismatch' }),
    // session.taskId points elsewhere
    pair({ id: 't-a', sessionId: 's-a' }, { id: 's-a', taskId: 't-other' }),
    // workspace mismatch between the task and its session
    pair({ id: 't-ws', sessionId: 's-ws', workspace: B }, { id: 's-ws', workspace: A }),
    // archived
    pair({ id: 't-arch', sessionId: 's-arch' }, { id: 's-arch', archived: true }),
    // child agent
    pair({ id: 't-child', sessionId: 's-child' }, { id: 's-child', isChild: true }),
    // fork / parented session
    pair({ id: 't-parent', sessionId: 's-parent' }, { id: 's-parent', parentId: 'root' }),
    // excluded session id (the excluded list is not a path tree)
    pair({ id: 't-excluded', sessionId: EXCLUDED_SESSION }, { id: EXCLUDED_SESSION }),
    // derived managed flag explicitly false
    pair({ id: 't-flag', sessionId: 's-flag' }, { id: 's-flag', managed: false }),
  ];
  const tasks = cases.map((item) => item.task);
  const sessions = cases.map((item) => item.session);

  const taken = pair(
    { id: 't-take', sessionId: 's-take', title: '接管任务', status: 'running', takeover: true, updated: 700 },
    { id: 's-take', takeover: true, managed: false, updated: 710 },
  );
  const takenUnauthorized = pair(
    {
      id: 't-take-u',
      sessionId: 's-take-u',
      title: '未授权接管',
      status: 'running',
      takeover: true,
      workspace: '/work/other',
    },
    { id: 's-take-u', takeover: true, managed: false, workspace: '/work/other' },
  );
  const rows = buildLocalProgress(
    snap(
      [...tasks, taken.task, takenUnauthorized.task],
      [...sessions, taken.session, takenUnauthorized.session],
    ),
    policy,
  );

  assert.deepEqual(rows.map((row) => row.id), ['s-take']);
  const row = rows[0];
  assert.equal(row.relation, 'observed');
  assert.equal(row.taskId, 't-take');
  assert.equal(row.group, 'attention');
  assert.equal(row.statusLabel, '你已接管');
  assert.equal(row.owner, '你');
  assert.deepEqual(row.files, []);
});

test('已取消任务退出托管，仅在授权观察范围内诚实标示', () => {
  const cancelled = makeTask({
    id: 't-cancel',
    sessionId: 's-cancel',
    title: '取消的任务',
    status: 'cancelled',
    updated: 700,
    runs: [makeRun({ id: 'run-cancel', sessionId: 's-cancel', status: 'cancelled' })],
    files: [makeFile({ path: 'out/partial.md', runId: 'run-cancel', version: 'v-cancel', snapshotAvailable: true })],
  });
  // Manager.detach() turns the cancelled task session back into an ordinary chat.
  const detached = makeSession({ id: 's-cancel', kind: 'chat', title: '原会话', updated: 710 });

  const stillLinked = pair(
    {
      id: 't-cancel-linked',
      sessionId: 's-cancel-linked',
      title: '仍带链接的取消任务',
      status: 'cancelled',
      updated: 720,
    },
    { id: 's-cancel-linked', updated: 730 },
  );
  const unauthorizedTask = makeTask({
    id: 't-cancel-u',
    sessionId: 's-cancel-u',
    status: 'cancelled',
    workspace: '/work/other',
    updated: 800,
  });
  const unauthorized = makeSession({ id: 's-cancel-u', workspace: '/work/other', updated: 810 });
  const excludedTask = makeTask({
    id: 't-cancel-e',
    sessionId: EXCLUDED_SESSION,
    status: 'cancelled',
    workspace: A,
    updated: 900,
  });
  const excluded = makeSession({ id: EXCLUDED_SESSION, workspace: A, updated: 910 });
  const archivedTask = makeTask({ id: 't-cancel-a', sessionId: 's-cancel-a', status: 'cancelled' });
  const archived = makeSession({ id: 's-cancel-a', archived: true });

  const rows = buildLocalProgress(
    snap(
      [cancelled, stillLinked.task, unauthorizedTask, excludedTask, archivedTask],
      [detached, stillLinked.session, unauthorized, excluded, archived],
    ),
    policy,
  );

  assert.deepEqual(rows.map((row) => row.id).sort(), ['s-cancel', 's-cancel-linked']);
  for (const row of rows) {
    assert.equal(row.relation, 'observed');
    assert.equal(row.group, 'finished');
    assert.equal(row.statusLabel, '已取消');
    assert.equal(row.owner, '个人助理');
    assert.deepEqual(row.files, []);
  }
  const detachedRow = rows.find((row) => row.id === 's-cancel')!;
  assert.equal(detachedRow.taskId, 't-cancel');
  assert.equal(detachedRow.title, '取消的任务');
  assert.equal(detachedRow.updated, 700);
});

test('普通只读会话仅返回实际授权路径、独立且非临时的元数据', () => {
  const allowed = makeSession({
    id: 'chat-ok',
    title: '项目会话',
    workspace: A,
    updated: 50,
    lastReplyId: 'reply-1',
  });
  const rejected = [
    makeSession({ id: 'chat-wrong-project', workspace: '/work/other' }),
    makeSession({ id: 'chat-subpath', workspace: A + '/sub' }),
    makeSession({ id: EXCLUDED_SESSION, workspace: A }),
    makeSession({ id: 'chat-temp', temporary: true }),
    makeSession({ id: 'chat-temp-marker', workspace: '__forest-temporary__', temporary: false }),
    makeSession({ id: 'chat-archived', archived: true }),
    makeSession({ id: 'chat-child', isChild: true }),
    makeSession({ id: 'chat-fork', parentId: 'chat-ok' }),
    makeSession({ id: 'chat-task-id', taskId: 't1' }),
    makeSession({ id: 'chat-managed', managed: true }),
    makeSession({ id: 'chat-takeover', takeover: true }),
    makeSession({ id: 'chat-delegated', delegationRoot: A }),
    makeSession({ id: 'chat-assistant', kind: 'assistant' }),
  ];
  const rows = buildLocalProgress(snap([], [allowed, ...rejected]), policy);
  const row = single(rows);
  assert.equal(row.id, 'chat-ok');
  assert.equal(row.sessionId, 'chat-ok');
  assert.equal(row.taskId, undefined);
  assert.equal(row.title, '项目会话');
  assert.equal(row.group, 'finished');
  assert.equal(row.statusLabel, '本轮已结束，空闲不代表已交付');
  assert.equal(row.relation, 'observed');
  assert.equal(row.owner, '默认助理／未指定');
  assert.equal(row.updated, 50);
  assert.deepEqual(row.files, []);
});

test('授权按 canonical workspace 严格相同：嵌套需单独授权，不做归一化，根路径无效', () => {
  const nested = makeSession({ id: 'chat-nested', workspace: NESTED, status: 'running' });
  const root = makeSession({ id: 'chat-root', workspace: '/', status: 'running' });
  const caseVariant = makeSession({ id: 'chat-case', workspace: '/Work/project-a', status: 'running' });
  const trailing = makeSession({ id: 'chat-trailing', workspace: A + '/', status: 'running' });
  const traversal = makeSession({
    id: 'chat-traversal',
    workspace: A + '/../project-b',
    status: 'running',
  });
  const nfd = makeSession({ id: 'chat-nfd', workspace: '/work/cafe\u0301', status: 'running' });
  const nfc = makeSession({ id: 'chat-nfc', workspace: '/work/caf\u00e9', status: 'running' });

  // A alone never authorizes its nested project or path variants.
  assert.deepEqual(buildLocalProgress(snap([], [nested]), { projects: [A], excluded: [] }), []);
  assert.deepEqual(
    buildLocalProgress(snap([], [nested, root, caseVariant, trailing, traversal]), policy),
    [],
  );

  // Nested projects are visible only when explicitly listed.
  const nestedRows = buildLocalProgress(snap([], [nested]), { projects: [NESTED], excluded: [] });
  assert.deepEqual(nestedRows.map((row) => row.id), ['chat-nested']);

  // Root is never accepted as an authorization, even when listed.
  assert.deepEqual(buildLocalProgress(snap([], [root]), { projects: ['/'], excluded: [] }), []);

  // NFC and NFD spellings are distinct and must not be merged.
  assert.deepEqual(
    buildLocalProgress(snap([], [nfd, nfc]), { projects: ['/work/caf\u00e9'], excluded: [] }).map(
      (row) => row.id,
    ),
    ['chat-nfc'],
  );
  assert.deepEqual(
    buildLocalProgress(snap([], [nfd, nfc]), { projects: ['/work/cafe\u0301'], excluded: [] }).map(
      (row) => row.id,
    ),
    ['chat-nfd'],
  );
});

test('excluded 只按 sessionId 解释，不按工作区路径排除普通会话', () => {
  const session = makeSession({ id: 'chat-visible', workspace: A, status: 'running', updated: 10 });
  const rows = buildLocalProgress(snap([], [session]), { projects: [A], excluded: [A, NESTED] });
  assert.deepEqual(rows.map((row) => row.id), ['chat-visible']);
  const hidden = buildLocalProgress(snap([], [session]), { projects: [A], excluded: ['chat-visible'] });
  assert.deepEqual(hidden, []);
});

test('review、scheduled、missed、paused、interrupted 等状态均可解释', () => {
  assert.deepEqual(
    (({ group, statusLabel, files }) => ({ group, statusLabel, files }))(
      managedRow({ status: 'review' }, { status: 'idle' }),
    ),
    { group: 'working', statusLabel: '待核验', files: [] },
  );
  assert.equal(managedRow({ status: 'review', reviewInterrupted: true }).statusLabel, '核验中断');
  assert.equal(managedRow({ status: 'review', needsVerification: true }).statusLabel, '待核对');

  const nextAt = Date.UTC(2026, 0, 2, 3, 4, 5);
  const scheduled = managedRow({ status: 'scheduled', next: nextAt }, { status: 'idle' });
  assert.equal(scheduled.group, 'working');
  assert.equal(scheduled.statusLabel, '待计划执行');
  assert.equal(scheduled.next, new Date(nextAt).toISOString());

  const pausedSchedule = managedRow({ status: 'scheduled', paused: true, next: nextAt }, { status: 'idle' });
  assert.equal(pausedSchedule.group, 'attention');
  assert.equal(pausedSchedule.statusLabel, '计划已暂停');
  assert.match(pausedSchedule.next, /原计划/);

  const scheduledWithoutTime = managedRow({ status: 'scheduled' }, { status: 'idle' });
  assert.equal(scheduledWithoutTime.next, '等待计划执行');

  const missed = managedRow({ status: 'missed' }, { status: 'idle' });
  assert.equal(missed.group, 'attention');
  assert.equal(missed.statusLabel, '错过执行');

  const paused = managedRow({ status: 'paused' }, { status: 'idle' });
  assert.equal(paused.group, 'attention');
  assert.equal(paused.statusLabel, '已暂停');

  const interrupted = managedRow({ status: 'stopped' }, { status: 'interrupted' });
  assert.equal(interrupted.group, 'attention');
  assert.equal(interrupted.statusLabel, '已中断');

  const stopped = managedRow({ status: 'stopped' }, { status: 'idle' });
  assert.equal(stopped.group, 'attention');
  assert.equal(stopped.statusLabel, '已停止');

  const failed = managedRow({ status: 'failed' }, { status: 'idle' });
  assert.equal(failed.group, 'attention');
  assert.equal(failed.statusLabel, '执行失败');

  const starting = managedRow({ status: 'running' }, { status: 'starting' });
  assert.equal(starting.group, 'working');
  assert.equal(starting.statusLabel, '正在启动');

  const busyWaiting = managedRow({ status: 'running' }, { status: 'waiting' });
  assert.equal(busyWaiting.group, 'attention');
  assert.equal(busyWaiting.statusLabel, '等待确认');
});

test('忙与待确认映射到三组且未知状态不写已完成', () => {
  const question = managedRow({
    status: 'waiting',
    pending: [{ id: 'p1', kind: 'question', title: '请选择', detail: '' }],
  });
  assert.equal(question.group, 'attention');
  assert.equal(question.statusLabel, '待回答');

  const approval = managedRow({
    status: 'waiting',
    pending: [{ id: 'p2', kind: 'approval', title: '允许写入', detail: '' }],
  });
  assert.equal(approval.group, 'attention');
  assert.equal(approval.statusLabel, '待批准');

  const quotaConfirm = managedRow(
    { status: 'running' },
    { status: 'waiting', quota: { state: 'confirm', resetAt: 1_700_000_000_000, queuedAt: 1 } },
  );
  assert.equal(quotaConfirm.group, 'attention');
  assert.equal(quotaConfirm.statusLabel, '待确认继续');

  const quotaWaiting = managedRow(
    { status: 'running' },
    { status: 'waiting', quota: { state: 'waiting', resetAt: 1_700_000_000_000, queuedAt: 1 } },
  );
  assert.equal(quotaWaiting.group, 'working');
  assert.equal(quotaWaiting.statusLabel, '额度等待');
  assert.match(quotaWaiting.next, /2023-11-14T22:13:20\.000Z/);

  const quotaBlocked = managedRow(
    { status: 'running' },
    { status: 'waiting', quota: { state: 'blocked', resetAt: 1, queuedAt: 1 } },
  );
  assert.equal(quotaBlocked.group, 'attention');
  assert.equal(quotaBlocked.statusLabel, '自动继续已暂停');

  const unknown = managedRow({ status: 'mystery' as Task['status'] }, { status: 'idle' });
  assert.equal(unknown.group, 'attention');
  assert.equal(unknown.statusLabel, '状态未知');
  assert.notEqual(unknown.statusLabel, '已完成');

  // A done task whose session is still active or failed cannot claim completion.
  assert.equal(managedRow({ status: 'done' }, { status: 'running' }).group, 'working');
  assert.equal(managedRow({ status: 'done' }, { status: 'failed' }).group, 'attention');
  assert.equal(managedRow({ status: 'done' }, { status: 'idle', error: '旧错误' }).statusLabel, '状态待核对');
  assert.equal(managedRow({ status: 'done' }, { status: 'idle' }).group, 'finished');
});

test('goal 与 idle 普通聊天没有完成依据时不冒充已办完', () => {
  const rowsFor = (overrides: Partial<Session>) =>
    buildLocalProgress(
      snap([], [makeSession({ id: 'chat', workspace: A, updated: 42, ...overrides })]),
      policy,
    );
  const observed = (overrides: Partial<Session>) => single(rowsFor(overrides));

  // Idle without a recorded turn has nothing actionable and is not counted.
  assert.deepEqual(rowsFor({ status: 'idle' }), []);
  assert.deepEqual(rowsFor({ status: 'idle', workMode: 'goal' }), []);

  // A recorded reply only proves a past turn; it never claims delivery or returns files.
  const idleWithReply = observed({ status: 'idle', lastReplyId: 'reply-1' });
  assert.equal(idleWithReply.group, 'finished');
  assert.equal(idleWithReply.statusLabel, '本轮已结束，空闲不代表已交付');
  assert.deepEqual(idleWithReply.files, []);

  const activeIdle = observed({
    status: 'idle',
    workMode: 'goal',
    goal: { version: 'v1', objective: '持续整理', status: 'active', attempts: 1, updated: 10 },
  });
  assert.equal(activeIdle.group, 'working');
  assert.equal(activeIdle.statusLabel, '目标待继续');

  const pausedGoal = observed({
    status: 'idle',
    workMode: 'goal',
    goal: { version: 'v2', objective: '持续整理', status: 'paused', attempts: 1, updated: 10 },
  });
  assert.equal(pausedGoal.group, 'attention');
  assert.equal(pausedGoal.statusLabel, '目标已暂停');

  const blockedGoal = observed({
    status: 'idle',
    workMode: 'goal',
    goal: { version: 'v3', objective: '持续整理', status: 'blocked', attempts: 1, updated: 10 },
  });
  assert.equal(blockedGoal.group, 'attention');
  assert.equal(blockedGoal.statusLabel, '目标受阻');

  const completedGoal = observed({
    status: 'idle',
    workMode: 'goal',
    goal: { version: 'v4', objective: '持续整理', status: 'completed', attempts: 1, updated: 10 },
  });
  assert.equal(completedGoal.group, 'finished');
  assert.equal(completedGoal.statusLabel, '目标已完成');

  const completedButActive = observed({
    status: 'running',
    workMode: 'goal',
    goal: { version: 'v5', objective: '持续整理', status: 'completed', attempts: 1, updated: 10 },
  });
  assert.equal(completedButActive.group, 'working');
  assert.notEqual(completedButActive.statusLabel, '目标已完成');

  const completedWithError = observed({
    status: 'idle',
    error: '历史错误',
    workMode: 'goal',
    goal: { version: 'v6', objective: '持续整理', status: 'completed', attempts: 1, updated: 10 },
  });
  assert.equal(completedWithError.group, 'attention');
  assert.equal(completedWithError.statusLabel, '状态待核对');

  assert.equal(observed({ status: 'running' }).group, 'working');
  assert.equal(observed({ status: 'waiting' }).group, 'attention');
  assert.equal(observed({ status: 'interrupted' }).statusLabel, '已中断');
  assert.equal(observed({ status: 'failed' }).statusLabel, '执行失败');
  assert.equal(observed({ status: 'mystery' as Session['status'] }).statusLabel, '状态未知');
});

test('无事的 idle 普通会话不纳入计数，不增加进行中', () => {
  const idle = [
    makeSession({ id: 'idle-1', status: 'idle', updated: 30 }),
    makeSession({ id: 'idle-2', status: 'idle', updated: 20 }),
    makeSession({ id: 'idle-3', status: 'idle', workMode: 'goal', updated: 10 }),
  ];
  assert.deepEqual(buildLocalProgress(snap([], idle), policy), []);

  const running = makeSession({ id: 'running-1', status: 'running', updated: 5 });
  const rows = buildLocalProgress(snap([], [...idle, running]), policy);
  assert.equal(rows.filter((row) => row.group === 'working').length, 1);
  assert.deepEqual(rows.map((row) => [row.id, row.group]), [['running-1', 'working']]);

  // A past reply moves an idle chat to finished, never into the working count.
  const replied = makeSession({
    id: 'idle-replied',
    status: 'idle',
    lastReplyId: 'reply-1',
    updated: 40,
  });
  const withReply = buildLocalProgress(snap([], [...idle, replied, running]), policy);
  assert.equal(withReply.filter((row) => row.group === 'working').length, 1);
  assert.deepEqual(withReply.map((row) => [row.id, row.group]), [
    ['running-1', 'working'],
    ['idle-replied', 'finished'],
  ]);
  assert.equal(withReply.find((row) => row.id === 'idle-replied')?.statusLabel, '本轮已结束，空闲不代表已交付');
  assert.deepEqual(withReply.find((row) => row.id === 'idle-replied')?.files, []);
});

test('文件只在当次终态、确切 runId、版本与可用快照同时匹配时返回', () => {
  const run = makeRun({ id: 'run-2', sessionId: 's1', status: 'done', at: 200 });
  const task = makeTask({
    id: 't1',
    sessionId: 's1',
    status: 'done',
    updated: 300,
    runs: [run],
    files: [
      makeFile({ path: 'out/report.md', version: 'v2', runId: 'run-2', at: 30, snapshotAvailable: true }),
      makeFile({ path: 'out/summary.md', version: 'v6', runId: 'run-2', at: 20, snapshotAvailable: true }),
      // old run
      makeFile({ path: 'out/old.md', version: 'v-old', runId: 'run-1', at: 40, snapshotAvailable: true }),
      // old version of the same path in the current run
      makeFile({ path: 'out/report.md', version: 'v1', runId: 'run-2', at: 10, snapshotAvailable: true }),
      // snapshot not available / unknown
      makeFile({ path: 'out/no-snapshot.md', version: 'v3', runId: 'run-2', at: 35, snapshotAvailable: false }),
      makeFile({ path: 'out/unknown-snapshot.md', version: 'v4', runId: 'run-2', at: 36, snapshotAvailable: undefined }),
      // missing version, wrong session, legacy without runId, invalid time
      makeFile({ path: 'out/no-version.md', version: '', runId: 'run-2', at: 37, snapshotAvailable: true }),
      makeFile({ path: 'out/other-session.md', sessionId: 'other', version: 'v5', runId: 'run-2', at: 38, snapshotAvailable: true }),
      makeFile({ path: 'out/legacy.md', version: 'v0', runId: undefined, at: 39, snapshotAvailable: true }),
      makeFile({ path: 'out/no-time.md', version: 'v7', runId: 'run-2', at: Number.NaN, snapshotAvailable: true }),
      // duplicate of a valid entry
      makeFile({ path: 'out/report.md', version: 'v2', runId: 'run-2', at: 30, snapshotAvailable: true }),
    ],
  });
  const session = makeSession({ id: 's1', kind: 'task', taskId: 't1', managed: true, status: 'idle' });
  const row = single(buildLocalProgress(snap([task], [session]), policy));
  assert.equal(row.group, 'finished');
  assert.equal(row.statusLabel, '已完成');
  assert.deepEqual(
    row.files.map((file) => [file.path, file.version, file.runId]),
    [
      ['out/report.md', 'v2', 'run-2'],
      ['out/summary.md', 'v6', 'run-2'],
    ],
  );
  // Pure function: source attachment array is untouched.
  assert.equal(task.files.length, 11);
});

test('旧失败结果、未到终态、run 不匹配或证据歧义时不返回文件', () => {
  // A new round must not inherit files from a previous failed run.
  const runningAfterFailure = managedRow({
    status: 'running',
    runs: [
      makeRun({ id: 'run-3', sessionId: 's1', status: 'running', at: 300 }),
      makeRun({ id: 'run-2', sessionId: 's1', status: 'failed', at: 200 }),
    ],
    files: [makeFile({ path: 'out/old-failed.md', version: 'v2', runId: 'run-2', snapshotAvailable: true })],
  });
  assert.deepEqual(runningAfterFailure.files, []);

  // Review is not a terminal delivery state, even when the worker run is review.
  const reviewing = managedRow({
    status: 'review',
    runs: [makeRun({ id: 'run-2', sessionId: 's1', status: 'review' })],
    files: [makeFile({ path: 'out/review.md', version: 'v2', runId: 'run-2', snapshotAvailable: true })],
  });
  assert.deepEqual(reviewing.files, []);

  // Task says done, but the latest run does not match that terminal state.
  const runMismatch = managedRow({
    status: 'done',
    runs: [makeRun({ id: 'run-2', sessionId: 's1', status: 'running' })],
    files: [makeFile({ path: 'out/mismatch.md', version: 'v2', runId: 'run-2', snapshotAvailable: true })],
  });
  assert.deepEqual(runMismatch.files, []);

  // Run belongs to a different session.
  const runOwnerMismatch = managedRow({
    status: 'done',
    runs: [makeRun({ id: 'run-2', sessionId: 'other', status: 'done' })],
    files: [makeFile({ path: 'out/mismatch.md', version: 'v2', runId: 'run-2', snapshotAvailable: true })],
  });
  assert.deepEqual(runOwnerMismatch.files, []);

  // Same path, same timestamp, two different versions is ambiguous.
  const ambiguous = managedRow({
    status: 'done',
    runs: [makeRun({ id: 'run-2', sessionId: 's1', status: 'done' })],
    files: [
      makeFile({ path: 'out/ambiguous.md', version: 'v-a', runId: 'run-2', at: 10, snapshotAvailable: true }),
      makeFile({ path: 'out/ambiguous.md', version: 'v-b', runId: 'run-2', at: 10, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(ambiguous.files, []);

  // One receipt version cannot stand for two different paths.
  const reusedVersion = managedRow({
    status: 'done',
    runs: [makeRun({ id: 'run-2', sessionId: 's1', status: 'done' })],
    files: [
      makeFile({ path: 'out/a.md', version: 'shared', runId: 'run-2', at: 20, snapshotAvailable: true }),
      makeFile({ path: 'out/b.md', version: 'shared', runId: 'run-2', at: 10, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(reusedVersion.files, []);

  // A failed current terminal run can expose only its own exact receipts, never the old failed ones.
  const failedCurrent = managedRow({
    status: 'failed',
    currentRunId: 'run-4',
    runs: [
      makeRun({ id: 'run-4', sessionId: 's1', status: 'failed', at: 400 }),
      makeRun({ id: 'run-3', sessionId: 's1', status: 'failed', at: 300 }),
    ],
    files: [
      makeFile({ path: 'out/current.md', version: 'v4', runId: 'run-4', at: 40, snapshotAvailable: true }),
      makeFile({ path: 'out/old.md', version: 'v3', runId: 'run-3', at: 30, snapshotAvailable: true }),
    ],
  });
  assert.equal(failedCurrent.statusLabel, '执行失败');
  assert.deepEqual(
    failedCurrent.files.map((file) => [file.path, file.runId]),
    [['out/current.md', 'run-4']],
  );
});

test('currentRunId 指向真实当前 run，missed 不冒充当前，缺失/跨 session/重复 fail closed', () => {
  const missed = makeRun({ id: 'run-missed', sessionId: 's1', status: 'missed', at: 500 });
  const done = makeRun({ id: 'run-done', sessionId: 's1', status: 'done', at: 200 });
  const files = [
    makeFile({ path: 'out/done.md', version: 'v-done', runId: 'run-done', at: 20, snapshotAvailable: true }),
    makeFile({ path: 'out/missed.md', version: 'v-missed', runId: 'run-missed', at: 50, snapshotAvailable: true }),
  ];

  // manager.miss can unshift missed before the real current run; currentRunId wins.
  const missedThenDone = managedRow({
    status: 'done',
    currentRunId: 'run-done',
    runs: [missed, done],
    files,
  });
  assert.deepEqual(
    missedThenDone.files.map((file) => [file.path, file.version, file.runId, file.sessionId]),
    [['out/done.md', 'v-done', 'run-done', 's1']],
  );
  for (const file of missedThenDone.files) {
    assert.equal(file.sessionId, missedThenDone.sessionId);
    assert.equal(file.snapshotAvailable, true);
  }

  // Legacy objects without currentRunId remain compatible only when the match is unique.
  const legacy = managedRow({ status: 'done', runs: [missed, done], files });
  assert.deepEqual(
    legacy.files.map((file) => [file.path, file.runId]),
    [['out/done.md', 'run-done']],
  );
  // Ambiguous legacy multiple matching runs fail closed.
  const legacyAmbiguous = managedRow({
    status: 'done',
    runs: [done, makeRun({ id: 'run-done-old', sessionId: 's1', status: 'done', at: 100 })],
    files: [files[0]],
  });
  assert.deepEqual(legacyAmbiguous.files, []);

  // A present currentRunId that does not resolve must never fall back to another run.
  for (const currentRunId of ['run-missing', 'run-missed', '', 'run-other']) {
    const row = managedRow({
      status: 'done',
      currentRunId,
      runs: [
        missed,
        done,
        makeRun({ id: 'run-other', sessionId: 'other', status: 'done', at: 150 }),
      ],
      files,
    });
    assert.deepEqual(row.files, []);
  }

  // Duplicate run ids are ambiguous and fail closed even if currentRunId names one.
  const duplicateRuns = managedRow({
    status: 'done',
    currentRunId: 'run-done',
    runs: [done, { ...done }],
    files: [files[0]],
  });
  assert.deepEqual(duplicateRuns.files, []);
});

test('显式 revisionOf 链复用同 session 的只读修订与部分重写', () => {
  const r1 = makeRun({ id: 'run-1', sessionId: 's1', status: 'revised', at: 100 });
  const r2 = makeRun({ id: 'run-2', sessionId: 's1', status: 'done', at: 200, revisionOf: 'run-1' });

  // Read-only revision: the current run wrote nothing, so the previous chain version is valid.
  const readOnly = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [r2, r1],
    files: [makeFile({ path: 'docs/report.md', version: 'v1', runId: 'run-1', at: 10, snapshotAvailable: true })],
  });
  assert.deepEqual(
    readOnly.files.map((file) => [file.path, file.version, file.runId]),
    [['docs/report.md', 'v1', 'run-1']],
  );

  // Partial rewrite: the rewritten path uses the new version, untouched paths inherit from r1.
  const partial = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [r2, r1],
    files: [
      makeFile({ path: 'docs/a.md', version: 'v2', runId: 'run-2', at: 30, snapshotAvailable: true }),
      makeFile({ path: 'docs/a.md', version: 'v1', runId: 'run-1', at: 10, snapshotAvailable: true }),
      makeFile({ path: 'docs/b.md', version: 'v1b', runId: 'run-1', at: 10, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(
    partial.files.map((file) => [file.path, file.version, file.runId]),
    [
      ['docs/a.md', 'v2', 'run-2'],
      ['docs/b.md', 'v1b', 'run-1'],
    ],
  );
});

test('无关重试与旧失败轮不回到当前成果', () => {
  const failed = makeRun({ id: 'run-failed', sessionId: 's1', status: 'failed', at: 200 });
  const old = makeRun({ id: 'run-old', sessionId: 's1', status: 'done', at: 100 });
  const current = makeRun({ id: 'run-current', sessionId: 's1', status: 'done', at: 300 });
  const oldFiles = [
    makeFile({ path: 'out/old-failed.md', version: 'v-failed', runId: 'run-failed', at: 20, snapshotAvailable: true }),
    makeFile({ path: 'out/old.md', version: 'v-old', runId: 'run-old', at: 10, snapshotAvailable: true }),
  ];

  // Retry has no revisionOf link: neither the failed run nor an older done run is inherited.
  const retryWithoutOwnFiles = managedRow({
    status: 'done',
    currentRunId: 'run-current',
    runs: [current, failed, old],
    files: oldFiles,
  });
  assert.deepEqual(retryWithoutOwnFiles.files, []);

  const retryWithOwnFile = managedRow({
    status: 'done',
    currentRunId: 'run-current',
    runs: [current, failed, old],
    files: [
      makeFile({ path: 'out/current.md', version: 'v-current', runId: 'run-current', at: 30, snapshotAvailable: true }),
      ...oldFiles,
    ],
  });
  assert.deepEqual(
    retryWithOwnFile.files.map((file) => [file.path, file.version, file.runId]),
    [['out/current.md', 'v-current', 'run-current']],
  );
});

test('不完整、交叉或循环修订链保守失败', () => {
  const own = makeFile({ path: 'out/own.md', version: 'v2', runId: 'run-2', at: 20, snapshotAvailable: true });
  const current = makeRun({ id: 'run-2', sessionId: 's1', status: 'done', at: 200, revisionOf: 'run-1' });

  // Missing revision target.
  const missing = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [current, makeRun({ id: 'run-1', sessionId: 's1', status: 'revised', at: 100, revisionOf: 'missing' })],
    files: [own],
  });
  assert.deepEqual(missing.files, []);

  // Cross-session revision target.
  const cross = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [current, makeRun({ id: 'run-1', sessionId: 'other', status: 'revised', at: 100 })],
    files: [own],
  });
  assert.deepEqual(cross.files, []);

  // Cycle.
  const cycle = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [
      current,
      makeRun({ id: 'run-1', sessionId: 's1', status: 'revised', at: 100, revisionOf: 'run-2' }),
    ],
    files: [own],
  });
  assert.deepEqual(cycle.files, []);
});

test('同路径最新版本缺快照或同时点多版本时不退回旧版、不误开同名陈旧文件', () => {
  const r1 = makeRun({ id: 'run-1', sessionId: 's1', status: 'revised', at: 100 });
  const r2 = makeRun({ id: 'run-2', sessionId: 's1', status: 'done', at: 200, revisionOf: 'run-1' });

  // Latest chain version lacks a snapshot: omit the path instead of returning v1.
  const noFallback = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [r2, r1],
    files: [
      makeFile({ path: 'docs/report.md', version: 'v2', runId: 'run-2', at: 20, snapshotAvailable: false }),
      makeFile({ path: 'docs/report.md', version: 'v1', runId: 'run-1', at: 10, snapshotAvailable: true }),
      makeFile({ path: 'docs/keep.md', version: 'v1k', runId: 'run-1', at: 10, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(
    noFallback.files.map((file) => [file.path, file.version, file.runId]),
    [['docs/keep.md', 'v1k', 'run-1']],
  );

  // Same timestamp, two versions in the chain: do not guess.
  const tie = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [r2, r1],
    files: [
      makeFile({ path: 'docs/tie.md', version: 'v2', runId: 'run-2', at: 20, snapshotAvailable: true }),
      makeFile({ path: 'docs/tie.md', version: 'v1', runId: 'run-1', at: 20, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(tie.files, []);

  // Unrelated old run has an available same-named snapshot, but the current run does not: never open it.
  const staleSameName = managedRow({
    status: 'done',
    currentRunId: 'run-2',
    runs: [
      makeRun({ id: 'run-2', sessionId: 's1', status: 'done', at: 200 }),
      makeRun({ id: 'run-1', sessionId: 's1', status: 'done', at: 100 }),
    ],
    files: [
      makeFile({ path: 'docs/report.md', version: 'v2', runId: 'run-2', at: 20, snapshotAvailable: false }),
      makeFile({ path: 'docs/report.md', version: 'v1', runId: 'run-1', at: 10, snapshotAvailable: true }),
    ],
  });
  assert.deepEqual(staleSameName.files, []);
});

test('owner 显示稳定绑定角色名，无角色与接管使用诚实文案', () => {
  const agent = { id: 'analyst', name: '研究助理', prompt: '', pinned: false };
  const managed = pair({ id: 't-role', sessionId: 's-role' }, { id: 's-role', agent });
  const managedRow = single(buildLocalProgress(snap([managed.task], [managed.session]), policy));
  assert.equal(managedRow.owner, '研究助理');
  assert.equal(managedRow.relation, 'managed');

  const observed = makeSession({ id: 'chat-role', status: 'running', agent });
  const observedRow = single(buildLocalProgress(snap([], [observed]), policy));
  assert.equal(observedRow.owner, '研究助理');
  assert.equal(observedRow.relation, 'observed');

  const fallback = makeSession({ id: 'chat-fallback', status: 'running' });
  const fallbackRow = single(buildLocalProgress(snap([], [fallback]), policy));
  assert.equal(fallbackRow.owner, '默认助理／未指定');
  assert.equal(fallbackRow.relation, 'observed');

  const managedNoRole = pair({ id: 't-no-role', sessionId: 's-no-role' });
  const managedNoRoleRow = single(
    buildLocalProgress(snap([managedNoRole.task], [managedNoRole.session]), policy),
  );
  assert.equal(managedNoRoleRow.owner, '助理托管');
});

test('重复 session/task 只产出一条，同一 sessionId 不重复且托管绑定优先', () => {
  const bound = pair(
    { id: 't-bound', sessionId: 's-dup', title: '绑定的任务', status: 'running', updated: 200 },
    { id: 's-dup', updated: 100 },
  );
  const stale = makeTask({
    id: 't-stale',
    sessionId: 's-dup',
    title: '陈旧任务',
    status: 'done',
    updated: 999,
  });
  const archivedDuplicate = makeSession({
    id: 's-dup',
    kind: 'task',
    taskId: 't-stale',
    managed: true,
    archived: true,
    updated: 10_000,
  });
  const duplicateTask = makeTask({
    id: 't-bound',
    sessionId: 's-dup',
    title: '旧的重复任务记录',
    status: 'failed',
    updated: 50,
  });
  const duplicateSession = makeSession({
    id: 's-dup',
    kind: 'task',
    taskId: 't-bound',
    managed: true,
    title: '重复会话',
    updated: 20,
  });

  const rows = buildLocalProgress(
    snap(
      [stale, bound.task, duplicateTask],
      [archivedDuplicate, bound.session, duplicateSession],
    ),
    policy,
  );
  const row = single(rows);
  assert.equal(row.id, 's-dup');
  assert.equal(row.sessionId, 's-dup');
  assert.equal(row.taskId, 't-bound');
  assert.equal(row.title, '绑定的任务');
  assert.equal(row.relation, 'managed');
  assert.equal(row.updated, 200);

  // Duplicate ordinary observed sessions also collapse to one real source id.
  const observedRows = buildLocalProgress(
    snap(
      [],
      [
        makeSession({ id: 'chat-dup', title: '旧标题', updated: 10, lastReplyId: 'reply-dup' }),
        makeSession({ id: 'chat-dup', title: '新标题', updated: 30, lastReplyId: 'reply-dup' }),
      ],
    ),
    policy,
  );
  const observed = single(observedRows);
  assert.equal(observed.id, 'chat-dup');
  assert.equal(observed.title, '新标题');
  assert.equal(observed.updated, 30);
});

test('输出按 attention、working、finished 排序且组内按更新时间倒序', () => {
  const waiting = pair(
    { id: 't-attention', sessionId: 's-attention', title: '待确认', status: 'waiting', updated: 10 },
    { id: 's-attention', status: 'waiting' },
  );
  const running = pair(
    { id: 't-working', sessionId: 's-working', title: '进行中', status: 'running', updated: 50 },
    { id: 's-working', status: 'running' },
  );
  const done = pair(
    { id: 't-finished', sessionId: 's-finished', title: '已完成', status: 'done', updated: 30 },
    { id: 's-finished', status: 'idle' },
  );
  const rows = buildLocalProgress(
    snap(
      [done.task, running.task, waiting.task],
      [done.session, running.session, waiting.session],
    ),
    policy,
  );
  assert.deepEqual(rows.map((row) => row.group), ['attention', 'working', 'finished']);
  assert.deepEqual(rows.map((row) => row.id), ['s-attention', 's-working', 's-finished']);
});
