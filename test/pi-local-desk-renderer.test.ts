import assert from 'node:assert/strict';
import test from 'node:test';
import type { LocalDeskRow, LocalDeskView } from '../src/pi/local-desk-contract';
import type { Session, Settings, View } from '../src/pi/shared';
import {
  bindableRows,
  boardRows,
  boundSources,
  canToggleProject,
  deskCounts,
  findRow,
  formatDeskTime,
  groupRows,
  holdPreview,
  isBound,
  mutationRequest,
  openableFiles,
  ownerIdOf,
  readRequest,
  relationLabel,
  retainPreview,
  reviewItems,
  rowNextLabel,
  summaryLine,
  textOrUnknown,
  visibleRows,
  type HeldPreview,
} from '../src/pi/renderer/local-desk-model';
import {
  agentUsable,
  roleAssignable,
  roleBlockReason,
  roleSessions,
  sessionStatusLabel,
} from '../src/pi/renderer/session-role-model';

const CURRENT = 'session-current';

function row(extra: Partial<LocalDeskRow> & { id: string }): LocalDeskRow {
  return {
    id: extra.id,
    sessionId: extra.sessionId ?? 'session-' + extra.id,
    title: extra.title ?? '事项 ' + extra.id,
    group: extra.group ?? 'working',
    statusLabel: extra.statusLabel ?? '进行中',
    updated: extra.updated ?? 1_700_000_000_000,
    relation: extra.relation ?? 'observed',
    owner: extra.owner ?? '调研员',
    next: extra.next ?? '',
    files: extra.files ?? [],
  };
}

function view(extra: Partial<LocalDeskView> = {}): LocalDeskView {
  return {
    ownerId: 'owner-1',
    canObserveProject: true,
    projectAllowed: true,
    sessionExcluded: false,
    rows: [],
    items: [],
    sources: [],
    ...extra,
  };
}

// Two waiting on the user, three running, three recently finished, plus two rows the
// host never projected as observable.
const sample = view({
  rows: [
    row({ id: 'a1', group: 'attention', relation: 'managed', next: '等你确认收件人' }),
    row({ id: 'a2', group: 'attention' }),
    row({ id: 'w1', group: 'working' }),
    row({ id: 'w2', group: 'working', relation: 'managed' }),
    row({ id: 'w3', group: 'working' }),
    row({ id: 'f1', group: 'finished' }),
    row({ id: 'f2', group: 'finished' }),
    row({ id: 'f3', group: 'finished' }),
    row({ id: 'private', group: 'attention', relation: 'secret' as LocalDeskRow['relation'] }),
    row({ id: 'unknown-group', group: 'queued' as LocalDeskRow['group'] }),
  ],
});

test('Only explicitly projected rows are listed and counted', () => {
  assert.deepEqual(deskCounts(sample, CURRENT), { attention: 2, working: 3, finished: 3 });
  assert.deepEqual(visibleRows(sample, CURRENT).map((r) => r.id), [
    'a1',
    'a2',
    'w1',
    'w2',
    'w3',
    'f1',
    'f2',
    'f3',
  ]);
  assert.equal(summaryLine(sample, CURRENT), '2 项待你处理 · 3 项进行中');
  const groups = groupRows(visibleRows(sample, CURRENT));
  assert.equal(groups.attention[0].id, 'a1');
  assert.equal(relationLabel(groups.attention[0]), '已接手');
  assert.equal(relationLabel(groups.attention[1]), '仅观察');
  assert.equal(rowNextLabel(groups.attention[0]), '等你确认收件人');
  assert.equal(rowNextLabel(groups.attention[1]), undefined);
});

test('The line stays one row and never counts what it cannot see', () => {
  assert.equal(summaryLine(view(), CURRENT), '当前授权范围内没有待处理或进行中的事项');
  assert.equal(
    summaryLine(view({ rows: [row({ id: 'f', group: 'finished' })] }), CURRENT),
    '当前授权范围内没有待处理或进行中的事项 · 1 项最近结束',
  );
  assert.equal(summaryLine(view({ sessionExcluded: true }), CURRENT), '本会话已排除在可见范围外');
  assert.equal(summaryLine(view({ ownerId: null }), CURRENT), '暂无授权范围 · 请在侧栏打开「个人助理」初始化');
});

test('No owner, an excluded session or an unknown relation fails closed', () => {
  const revoked = view({
    ownerId: null,
    rows: [row({ id: 'a' })],
    sources: ['a'],
    items: [{ id: 'i1', text: '核对发票', checked: false }],
  });
  assert.deepEqual(visibleRows(revoked, CURRENT), []);
  assert.deepEqual(boundSources(revoked), []);
  assert.deepEqual(boardRows(revoked, CURRENT), []);
  assert.deepEqual(bindableRows(revoked, CURRENT), []);
  assert.deepEqual(reviewItems(revoked), []);
  assert.equal(canToggleProject(revoked), false);
  assert.equal(ownerIdOf(revoked), null);
  assert.equal(mutationRequest(CURRENT, ownerIdOf(revoked), { op: 'add', text: 'x' }), undefined);
  const excluded = view({
    sessionExcluded: true,
    rows: [row({ id: 'here', sessionId: CURRENT }), row({ id: 'there', sessionId: 'other' })],
  });
  assert.deepEqual(
    visibleRows(excluded, CURRENT).map((r) => r.id),
    ['there'],
  );
  assert.deepEqual(visibleRows(undefined, CURRENT), []);
  assert.deepEqual(boundSources(undefined), []);
  assert.deepEqual(boardRows(undefined, CURRENT), []);
  assert.deepEqual(bindableRows(undefined, CURRENT), []);
  assert.deepEqual(reviewItems(undefined), []);
});

test('Duplicated ids count once and missing facts read as unknown', () => {
  const duplicated = view({ rows: [row({ id: 'a' }), row({ id: 'a', group: 'attention' })] });
  assert.deepEqual(
    visibleRows(duplicated, CURRENT).map((r) => r.id),
    ['a'],
  );
  assert.deepEqual(deskCounts(duplicated, CURRENT), { attention: 0, working: 1, finished: 0 });
  assert.equal(textOrUnknown(''), '未知');
  assert.equal(textOrUnknown(undefined), '未知');
  assert.equal(formatDeskTime(0), '未知');
  assert.equal(formatDeskTime(Number.NaN), '未知');
  assert.match(formatDeskTime(1_700_000_000_000), /\d/);
});

test('Reads need no owner; every mutation carries the owner of the last read', () => {
  assert.deepEqual(readRequest(CURRENT), { sessionId: CURRENT, op: 'read' });
  const ownerId = 'owner-1';
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'project', enabled: true }), {
    sessionId: CURRENT,
    ownerId,
    op: 'project',
    enabled: true,
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'exclude', excluded: true }), {
    sessionId: CURRENT,
    ownerId,
    op: 'exclude',
    excluded: true,
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'add', text: '核对发票' }), {
    sessionId: CURRENT,
    ownerId,
    op: 'add',
    text: '核对发票',
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'check', itemId: 'i1', checked: true }), {
    sessionId: CURRENT,
    ownerId,
    op: 'check',
    itemId: 'i1',
    checked: true,
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'remove', itemId: 'i1' }), {
    sessionId: CURRENT,
    ownerId,
    op: 'remove',
    itemId: 'i1',
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'bind', sourceId: 's1', bound: true }), {
    sessionId: CURRENT,
    ownerId,
    op: 'bind',
    sourceId: 's1',
    bound: true,
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'locate', sourceId: 's1' }), {
    sessionId: CURRENT,
    ownerId,
    op: 'locate',
    sourceId: 's1',
  });
  assert.deepEqual(mutationRequest(CURRENT, ownerId, { op: 'openFile', sourceId: 's1', version: 'v1' }), {
    sessionId: CURRENT,
    ownerId,
    op: 'openFile',
    sourceId: 's1',
    version: 'v1',
  });
  assert.equal(mutationRequest(CURRENT, null, { op: 'locate', sourceId: 's1' }), undefined);
  assert.equal(mutationRequest(CURRENT, '', { op: 'locate', sourceId: 's1' }), undefined);
});

test('Only an exact pinned version may be opened', () => {
  const files = openableFiles(
    row({
      id: 'a',
      files: [
        { path: 'out/report.md', sessionId: 's', at: 1, version: 'v1' },
        { path: 'out/report.md', sessionId: 's', at: 2 },
        { path: 'out/notes.md', sessionId: 's', at: 3, version: 'v2' },
        { path: 'out/report.md', sessionId: 's', at: 4, version: 'v1' },
      ],
    }),
  );
  assert.deepEqual(
    files.map((file) => file.key),
    ['out/report.md@v1', 'out/notes.md@v2'],
  );
  assert.equal(files[0].name, 'report.md');
});

test('A source may be opened only while its row is still visible', () => {
  assert.equal(findRow(sample, CURRENT, 'a1')?.sessionId, 'session-a1');
  assert.equal(findRow(sample, CURRENT, 'private'), undefined);
  assert.equal(findRow(view({ ownerId: 'owner-2', rows: [] }), CURRENT, 'a1'), undefined);
});

test('A preview survives only while its owner, source and version stay visible', () => {
  const rows = [
    row({ id: 'a1', files: [{ path: 'out/report.md', sessionId: 'session-a1', at: 1, version: 'v1' }] }),
  ];
  const answered = view({
    rows,
    preview: { path: 'out/report.md', version: 'v1', text: '结论', truncated: false },
  });
  const held = holdPreview(answered, CURRENT, 'a1', 'owner-1');
  assert.equal(held?.text, '结论');
  assert.equal(retainPreview(view({ rows }), CURRENT, held)?.text, '结论');
  // A new owner, a revoked owner, a vanished source or a vanished version drops it at once.
  assert.equal(retainPreview(view({ ownerId: 'owner-2', rows }), CURRENT, held), undefined);
  assert.equal(retainPreview(view({ ownerId: null, rows }), CURRENT, held), undefined);
  assert.equal(retainPreview(view({ rows: [] }), CURRENT, held), undefined);
  const otherVersion = view({
    rows: [
      row({ id: 'a1', files: [{ path: 'out/report.md', sessionId: 'session-a1', at: 2, version: 'v2' }] }),
    ],
  });
  assert.equal(retainPreview(otherVersion, CURRENT, held), undefined);
  // A preview that does not belong to the answered source or owner is refused.
  const foreign = view({
    rows,
    preview: { path: 'out/other.md', version: 'v9', text: 'x', truncated: true },
  });
  assert.equal(holdPreview(foreign, CURRENT, 'a1', 'owner-1'), undefined);
  assert.equal(holdPreview(answered, CURRENT, 'a1', 'owner-9'), undefined);
  assert.equal(retainPreview(view({ rows }), CURRENT, undefined as HeldPreview | undefined), undefined);
});

test('Rows are the authorization; sources are only board membership', () => {
  const visible = view({
    rows: [row({ id: 'a1', title: '竞品调研' }), row({ id: 'w1', title: '评审材料' })],
  });
  // Nothing bound yet: every visible row can join and nothing is on the board.
  assert.deepEqual(boundSources(visible), []);
  assert.deepEqual(boardRows(visible, CURRENT), []);
  assert.deepEqual(
    bindableRows(visible, CURRENT).map((r) => r.title),
    ['竞品调研', '评审材料'],
  );
  assert.equal(isBound(visible, 'a1'), false);
  // A row is visible and counted even when it is not bound to the board.
  assert.deepEqual(deskCounts(visible, CURRENT), { attention: 0, working: 2, finished: 0 });
});

test('First join: only the bound row reaches the board, named by its visible title', () => {
  const rows = [
    row({ id: 'a1', title: '竞品调研', statusLabel: '等你确认', updated: 10 }),
    row({ id: 'w1', title: '评审材料' }),
  ];
  const joined = view({ rows, sources: ['a1'] });
  assert.deepEqual(
    boardRows(joined, CURRENT).map((r) => r.title),
    ['竞品调研'],
  );
  assert.deepEqual(
    bindableRows(joined, CURRENT).map((r) => r.title),
    ['评审材料'],
  );
  assert.equal(isBound(joined, 'a1'), true);
  // An unbound visible row is never mislabelled as a board entry.
  assert.equal(
    boardRows(joined, CURRENT).some((r) => r.id === 'w1'),
    false,
  );
  // Binding changes nothing about the counts.
  assert.deepEqual(deskCounts(joined, CURRENT), deskCounts(view({ rows }), CURRENT));
});

test('A refresh shows the newest title, status and time of a bound row', () => {
  const before = view({
    rows: [row({ id: 'a1', title: '竞品调研', statusLabel: '进行中', updated: 10 })],
    sources: ['a1'],
  });
  const after = view({
    rows: [row({ id: 'a1', title: '竞品调研（修订）', statusLabel: '已完成', updated: 99 })],
    sources: ['a1'],
  });
  assert.equal(boardRows(before, CURRENT)[0].title, '竞品调研');
  const refreshed = boardRows(after, CURRENT);
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].title, '竞品调研（修订）');
  assert.equal(refreshed[0].statusLabel, '已完成');
  assert.equal(refreshed[0].updated, 99);
});

test('Unbinding or losing visibility keeps no title and never revives it', () => {
  const rows = [row({ id: 'a1', title: '竞品调研' })];
  // Unbound: the id leaves the board and the row can be picked again.
  const unbound = view({ rows, sources: [] });
  assert.deepEqual(boardRows(unbound, CURRENT), []);
  assert.deepEqual(
    bindableRows(unbound, CURRENT).map((r) => r.title),
    ['竞品调研'],
  );
  // Revoked: the id is still listed, but without a visible row there is nothing to name.
  const revoked = view({ rows: [], sources: ['a1'] });
  assert.deepEqual(boardRows(revoked, CURRENT), []);
  assert.deepEqual(bindableRows(revoked, CURRENT), []);
  assert.equal(isBound(revoked, 'a1'), true);
  // The row comes back later: an unbound id does not revive on the board.
  assert.deepEqual(boardRows(view({ rows, sources: [] }), CURRENT), []);
  // A bound id that returns with a row is shown again under its current title.
  const rebound = view({ rows: [row({ id: 'a1', title: '竞品调研（新版）' })], sources: ['a1'] });
  assert.deepEqual(
    boardRows(rebound, CURRENT).map((r) => r.title),
    ['竞品调研（新版）'],
  );
  // Duplicated or malformed ids never create a second entry.
  const duplicated = view({ rows, sources: ['a1', 'a1', ''] });
  assert.equal(boardRows(duplicated, CURRENT).length, 1);
  assert.deepEqual(boundSources(duplicated), ['a1']);
});

function session(extra: Partial<Session> & { id: string }): Session {
  return {
    kind: 'chat',
    title: extra.id,
    workspace: '/project',
    created: 1,
    updated: 2,
    model: 'fixture',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...extra,
  } as Session;
}

function viewOf(session: Session, extra: Partial<View> = {}): View {
  return { session, messages: [], delta: '', pending: [], queue: [], tools: [], ...extra } as View;
}

const settings: Settings = {
  permission: 'ask',
  defaultMode: 'steer',
  profiles: [
    {
      id: 'environment',
      model: 'fixture',
      baseUrl: 'http://127.0.0.1:1/v1',
      locked: false,
      active: true,
      thinkingMode: 'reasoning-effort',
      reasoningEffort: 'medium',
    },
    { id: 'locked', model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', locked: true, active: false },
  ],
  webProvider: 'duckduckgo',
  webConfigured: true,
};

test('Only an ordinary session the user edits can take a main Agent', () => {
  assert.equal(roleAssignable(session({ id: 'plain' })), true);
  assert.equal(roleAssignable(session({ id: 'child', isChild: true })), false);
  assert.equal(roleAssignable(session({ id: 'parented', parentId: 'p' })), false);
  assert.equal(roleAssignable(session({ id: 'managed', managed: true })), false);
  assert.equal(roleAssignable(session({ id: 'archived', archived: true })), false);
  assert.equal(roleAssignable(session({ id: 'task', taskId: 't' })), false);
  assert.equal(roleAssignable(session({ id: 'assistant', kind: 'assistant' })), false);
});

test('A busy, waiting, queued or goal-bound session keeps its current main Agent', () => {
  const plain = session({ id: 'plain' });
  assert.equal(roleBlockReason(plain, viewOf(plain)), undefined);
  assert.match(roleBlockReason(plain, undefined) ?? '', /未确认/);
  const running = session({ id: 'x', status: 'running' });
  assert.match(roleBlockReason(running, viewOf(running)) ?? '', /执行/);
  assert.match(
    roleBlockReason(plain, viewOf(plain, { pending: [{ id: 'p', kind: 'approval', title: 't', detail: 'd' }] })) ?? '',
    /审批/,
  );
  assert.match(
    roleBlockReason(
      plain,
      viewOf(plain, { queue: [{ id: 'q', text: 'x', mode: 'steer', status: 'queued', attachments: [] }] }),
    ) ?? '',
    /排队/,
  );
  const quota = session({ id: 'q', quota: { resetAt: 1, queuedAt: 1, state: 'waiting' } });
  assert.match(roleBlockReason(quota, viewOf(quota)) ?? '', /额度/);
  const goal = session({ id: 'g' });
  assert.match(
    roleBlockReason(
      goal,
      viewOf(goal, { session: { ...goal, goal: { version: 'v', objective: 'o', status: 'active', attempts: 0, updated: 1 } } }),
    ) ?? '',
    /目标/,
  );
  assert.match(roleBlockReason(plain, viewOf(plain, { delta: 'streaming' })) ?? '', /生成/);
  const child = session({ id: 'child', isChild: true });
  assert.match(roleBlockReason(child, viewOf(child)) ?? '', /普通会话/);
});

test('A role lists the sessions it leads apart from one-off assignments', () => {
  const agent = { id: 'researcher', name: '调研员', prompt: 'p', pinned: false };
  const bound = roleSessions(
    [
      session({ id: 'main-1', agent, updated: 10 }),
      session({ id: 'main-2', agent, updated: 30 }),
      session({ id: 'other', agent: { id: 'editor', name: '编辑', prompt: 'p', pinned: false } }),
      session({ id: 'child', agent, isChild: true, updated: 20 }),
      session({ id: 'archived', agent, archived: true }),
      session({ id: 'unbound' }),
    ],
    'researcher',
  );
  assert.deepEqual(
    bound.main.map((s) => s.id),
    ['main-2', 'main-1'],
  );
  assert.deepEqual(
    bound.temporary.map((s) => s.id),
    ['child'],
  );
  assert.equal(sessionStatusLabel(session({ id: 'x', status: 'waiting' })), '等待你的回复');
});

test('An unusable model keeps a role out of the picker', () => {
  assert.equal(agentUsable(settings, { id: 'a', name: 'A', prompt: 'p', pinned: false }), true);
  assert.equal(
    agentUsable(settings, { id: 'a', name: 'A', prompt: 'p', pinned: false, profileId: 'locked' }),
    false,
  );
  assert.equal(
    agentUsable(settings, { id: 'a', name: 'A', prompt: 'p', pinned: false, profileId: 'missing' }),
    false,
  );
  assert.equal(agentUsable(settings, { id: 'a', name: 'A', prompt: 'p', pinned: false, choice: 'nonsense' }), false);
});
