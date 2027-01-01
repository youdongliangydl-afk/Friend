import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  PersonalBoardItem,
  PersonalBoardThreadMessage,
  PersonalDecision,
  PersonalExecution,
} from '../src/pi/personal-board-contract';
import {
  boardCounts,
  boardReducer,
  canGrantProject,
  detailRequest,
  entryFollowUp,
  entryIsNew,
  entryRefusalMessage,
  executionCountLabel,
  executionFiles,
  groupItems,
  groupOf,
  initialBoardState,
  itemTone,
  listRequest,
  looksUnfinished,
  messageAuthor,
  noExecutionsLabel,
  parseDetail,
  parseList,
  parseScopeTargets,
  parseThread,
  runEntryFlow,
  scopeTargetsRequest,
  snapshotStillListed,
  sortExecutions,
  statusTone,
  threadRequest,
  type BoardAction,
  type BoardDetail,
  type BoardEntry,
  type BoardState,
  type BoardThread,
  type EntryDeps,
} from '../src/pi/renderer/personal-board-model';
import { BoardDetailView, BoardListView, BoardThreadView } from '../src/pi/renderer/personal-board-views';
import { DecisionCards } from '../src/pi/renderer/PersonalDecisionList';
import { personalMutationRequest, scopeMutationRequest } from '../src/pi/renderer/local-desk-model';

const SECRET = '9f3a';

test('decision cards expose explicit choices, rejection and supplement only in the Personal list', () => {
  const card: PersonalDecision = {
    id: 'decision-1', token: 'token-1', title: '报表助手 · 本版共用组件', detail: '<保留用户改动>',
    choices: [{ id: 'keep', label: '保留共用部分', detail: '继续独立验证 PDF。' }],
    allowReject: true, allowSupplement: true, state: 'pending', canCheck: true,
  };
  const submit = async () => ({ status: 'resolved' as const });
  const render = (decisions: PersonalDecision[]) => renderToStaticMarkup(createElement(DecisionCards, { decisions, submit }));
  assert.equal(render([]), '');
  const ready = render([card]);
  assert.match(ready, /待我处理 1/);
  assert.match(ready, /保留共用部分|继续独立验证 PDF/);
  assert.match(ready, /&lt;保留用户改动&gt;/);
  assert.match(ready, /拒绝/);
  assert.match(ready, /补充要求/);
  assert.match(ready, /提交决定/);
  assert.doesNotMatch(ready, /token-1|role="dialog"|aria-live/);
  const uncertain = render([{ ...card, state: 'uncertain' }]);
  assert.match(uncertain, /提交结果待核实/);
  assert.match(uncertain, /核对结果/);
  assert.doesNotMatch(uncertain, /提交决定/);
});

function item(extra: Partial<PersonalBoardItem> & { id: string }): PersonalBoardItem {
  return {
    id: extra.id,
    title: extra.title ?? '任务 ' + extra.id,
    phase: extra.phase ?? 'active',
    statusLabel: extra.statusLabel ?? '进行中',
    owner: extra.owner ?? '调研员',
    updated: extra.updated ?? 1_700_000_000_000,
    executionCount: extra.executionCount ?? 0,
  };
}

function execution(extra: Partial<PersonalExecution> & { sessionId: string }): PersonalExecution {
  return {
    sessionId: extra.sessionId,
    taskId: extra.taskId ?? 'task-' + extra.sessionId,
    title: extra.title ?? '分工 ' + extra.sessionId,
    statusLabel: extra.statusLabel ?? '进行中',
    owner: extra.owner ?? '调研员',
    updated: extra.updated ?? 1_700_000_000_000,
    files: extra.files ?? [],
  };
}

function message(extra: Partial<PersonalBoardThreadMessage> & { id: string }): PersonalBoardThreadMessage {
  return {
    id: extra.id,
    role: extra.role ?? 'assistant',
    text: extra.text ?? '内容',
    at: extra.at ?? 1_700_000_000_000,
    agentName: extra.agentName,
  };
}

function detail(over: Partial<BoardDetail> = {}): BoardDetail {
  return { item: item({ id: 't1' }), goal: '目标', summary: '进展', executions: [], ...over };
}

function thread(over: Partial<BoardThread> = {}): BoardThread {
  return { sessionId: 's1', title: '执行会话一', messages: [], truncated: false, ...over };
}

function reduce(state: BoardState, ...actions: BoardAction[]): BoardState {
  return actions.reduce(boardReducer, state);
}

test('Requests carry only the agreed fields and refuse an unusable id', () => {
  assert.deepEqual(listRequest('owner-1'), { op: 'list', ownerId: 'owner-1' });
  assert.deepEqual(detailRequest('owner-1', 't1'), { op: 'detail', ownerId: 'owner-1', itemId: 't1' });
  assert.deepEqual(threadRequest('owner-1', 't1', 's1'), { op: 'thread', ownerId: 'owner-1', itemId: 't1', sessionId: 's1' });
  assert.deepEqual(scopeTargetsRequest('owner-1'), { op: 'scopeTargets', ownerId: 'owner-1' });
  assert.equal(listRequest(''), undefined);
  assert.equal(detailRequest('owner-1', ''), undefined);
  assert.equal(threadRequest('owner-1', 't1', 'has space'), undefined);
  assert.equal(scopeTargetsRequest('owner 1'), undefined);
});

test('A list answer that is not the agreed shape yields nothing at all', () => {
  assert.equal(parseList(undefined), undefined);
  assert.equal(parseList({}), undefined);
  assert.equal(parseList({ items: 'x' }), undefined);
  const parsed = parseList({
    items: [
      item({ id: 'a' }),
      { id: 'b' },
      item({ id: 'a' }),
      { id: 'c', title: '阶段未知', phase: 'queued', statusLabel: 'x', owner: 'y', updated: 1, executionCount: 0 },
    ],
  });
  assert.deepEqual(
    parsed?.items.map((entry) => entry.id),
    ['a'],
  );
  assert.equal(parsed?.dropped, 3);
});

test('A detail answer keeps only real executions, one per session', () => {
  const parsed = parseDetail({
    item: item({ id: 't1' }),
    goal: 'g',
    summary: 's',
    executions: [execution({ sessionId: 's1' }), { sessionId: 's2' }, execution({ sessionId: 's1' }), execution({ sessionId: 's3' })],
  });
  assert.deepEqual(
    parsed?.detail.executions.map((run) => run.sessionId),
    ['s1', 's3'],
  );
  assert.equal(parsed?.dropped, 2);
  assert.equal(parseDetail({ item: item({ id: 't1' }), goal: 'g', summary: 's' }), undefined);
  assert.equal(parseDetail({ item: { id: 't1' }, goal: 'g', summary: 's', executions: [] }), undefined);
  assert.equal(parseDetail({ item: item({ id: 't1' }), goal: 1, summary: 's', executions: [] }), undefined);
});

test('A thread answer keeps only real messages and reports truncation', () => {
  const parsed = parseThread({
    sessionId: 's1',
    title: '执行',
    truncated: true,
    messages: [
      message({ id: 'm1' }),
      { id: 'm2', role: 'system', text: 'x', at: 1 },
      message({ id: 'm1' }),
      message({ id: 'm3', role: 'assistant', agentName: '调研员' }),
    ],
  });
  assert.deepEqual(
    parsed?.messages.map((entry) => entry.id),
    ['m1', 'm3'],
  );
  assert.equal(parsed?.truncated, true);
  assert.equal(parseThread({ sessionId: 's1', title: 'x', messages: [] }), undefined);
  assert.equal(messageAuthor(message({ id: 'm', role: 'user' })), '你');
  assert.equal(messageAuthor(message({ id: 'm', role: 'assistant', agentName: ' 调研员 ' })), '调研员');
  assert.equal(messageAuthor(message({ id: 'm', role: 'assistant', agentName: null })), '助理');
});

test('Scope candidates are manageable sessions, never tasks, and a temporary one cannot grant a project', () => {
  const targets = parseScopeTargets({
    targets: [
      { sessionId: 's1', title: '普通聊天', workspace: '/work/a', temporary: false, excluded: false, projectAllowed: true },
      { sessionId: 's2', title: '临时会话', workspace: '/work/b', temporary: true, excluded: false, projectAllowed: false },
      { sessionId: 's1', title: '重复', workspace: '/work/a', temporary: false, excluded: false, projectAllowed: true },
      { sessionId: 's3', title: '缺字段', workspace: '/work/c', temporary: false, excluded: false },
    ],
  });
  assert.deepEqual(
    targets?.map((target) => target.sessionId),
    ['s1', 's2'],
  );
  assert.equal(parseScopeTargets({ targets: 'x' }), undefined);
  assert.equal(canGrantProject(targets![0]!), true);
  assert.equal(canGrantProject(targets![1]!), false);
  assert.equal(
    canGrantProject({ sessionId: 's', title: 't', workspace: '/', temporary: false, excluded: false, projectAllowed: false }),
    false,
  );
  assert.equal(
    canGrantProject({ sessionId: 's', title: 't', workspace: 'relative', temporary: false, excluded: false, projectAllowed: false }),
    false,
  );
});

test('Three groups stay obvious, and a failure, a cancellation or a stop is never completed', () => {
  const items = [
    item({ id: 'p1', phase: 'planning', statusLabel: '待决定', updated: 10 }),
    item({ id: 'a1', phase: 'active', statusLabel: '执行中', updated: 30 }),
    item({ id: 'a2', phase: 'active', statusLabel: '已暂停', updated: 20 }),
    item({ id: 'd1', phase: 'done', statusLabel: '已完成', updated: 40 }),
    item({ id: 'd2', phase: 'done', statusLabel: '执行失败', updated: 50 }),
    item({ id: 'd3', phase: 'done', statusLabel: '已取消', updated: 60 }),
    item({ id: 'd4', phase: 'done', statusLabel: '已停止', updated: 70 }),
    item({ id: 'c1', phase: 'closed', statusLabel: '已结束', updated: 80 }),
  ];
  const groups = groupItems(items);
  assert.deepEqual(
    groups.planning.map((entry) => entry.id),
    ['p1'],
  );
  assert.deepEqual(
    groups.active.map((entry) => entry.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    groups.done.map((entry) => entry.id),
    ['d1'],
  );
  assert.deepEqual(
    groups.unfinished.map((entry) => entry.id),
    ['c1', 'd4', 'd3', 'd2'],
  );
  assert.deepEqual(boardCounts(items), { planning: 1, active: 2, done: 1, unfinished: 4 });
  assert.equal(groupOf(item({ id: 'x', phase: 'done', statusLabel: '执行失败' })), 'unfinished');
  assert.equal(itemTone(item({ id: 'x', phase: 'done', statusLabel: '已完成' })), 'done');
  assert.equal(itemTone(item({ id: 'x', phase: 'done', statusLabel: '执行失败' })), 'failed');
  assert.equal(itemTone(item({ id: 'x', phase: 'active', statusLabel: '已暂停' })), 'paused');
  assert.equal(itemTone(item({ id: 'x', phase: 'planning', statusLabel: '待决定' })), 'waiting');
  assert.equal(statusTone('待你确认'), 'waiting');
  assert.equal(looksUnfinished('已中断'), true);
  assert.equal(looksUnfinished('已完成'), false);
});

test('Explicit states and missing facts read as themselves', () => {
  assert.equal(noExecutionsLabel(item({ id: 'x', phase: 'planning' })), '这个任务还在规划中，还没有执行会话。');
  assert.equal(noExecutionsLabel(item({ id: 'x', phase: 'active' })), '这个任务还没有执行会话。');
  assert.equal(executionCountLabel(0), '暂无');
  assert.equal(executionCountLabel(2), '2 个');
  assert.equal(executionCountLabel(undefined), '未知');
  assert.deepEqual(
    sortExecutions([
      execution({ sessionId: 's1', updated: 10 }),
      execution({ sessionId: 's2', updated: 30 }),
      execution({ sessionId: 's3', updated: 20 }),
    ]).map((run) => run.sessionId),
    ['s2', 's3', 's1'],
  );
});

test('Only an entry with a pinned version may offer a snapshot', () => {
  const run = execution({
    sessionId: 's1',
    files: [
      { path: 'out/report.md', version: 'v1' },
      { path: 'out/report.md', version: '' },
      { path: 'out/notes.md', version: 'v2' },
      { path: 'out/report.md', version: 'v1' },
    ],
  });
  const files = executionFiles(run);
  assert.deepEqual(
    files.map((file) => file.key),
    ['out/report.md@v1', 'out/report.md@', 'out/notes.md@v2'],
  );
  assert.deepEqual(
    files.map((file) => file.openable),
    [true, false, true],
  );
  assert.equal(files[0]!.name, 'report.md');
  assert.equal(snapshotStillListed(detail({ executions: [run] }), 's1', 'out/report.md', 'v1'), true);
  assert.equal(snapshotStillListed(detail({ executions: [run] }), 's1', 'out/report.md', 'v9'), false);
  assert.equal(snapshotStillListed(detail({ executions: [run] }), 's2', 'out/report.md', 'v1'), false);
  assert.equal(snapshotStillListed(undefined, 's1', 'out/report.md', 'v1'), false);
});

test('A late list answer never replaces the current one', () => {
  const state = reduce(initialBoardState(), { type: 'list:start', requestId: 1 }, { type: 'list:start', requestId: 2 });
  assert.deepEqual(boardReducer(state, { type: 'list:ok', requestId: 1, items: [item({ id: 'old' })], dropped: 0 }).list.items, []);
  const fresh = boardReducer(state, { type: 'list:ok', requestId: 2, items: [item({ id: 'new' })], dropped: 0 });
  assert.deepEqual(
    fresh.list.items.map((entry) => entry.id),
    ['new'],
  );
  assert.equal(fresh.list.status, 'ready');
});

test('A failed read keeps no rows', () => {
  const state = reduce(
    initialBoardState(),
    { type: 'list:start', requestId: 1 },
    { type: 'list:ok', requestId: 1, items: [item({ id: 'a' })], dropped: 0 },
    { type: 'list:start', requestId: 2 },
    { type: 'list:fail', requestId: 2, message: '个人助理已关闭' },
  );
  assert.deepEqual(state.list.items, []);
  assert.equal(state.list.status, 'error');
  assert.equal(state.list.message, '个人助理已关闭');
});

test('Only the task the user opened may fill the detail', () => {
  const opened = reduce(initialBoardState(), { type: 'detail:open', requestId: 1, itemId: 't1' });
  assert.equal(boardReducer(opened, { type: 'detail:ok', requestId: 1, data: detail({ item: item({ id: 't2' }) }), dropped: 0 }).detail.data, undefined);
  assert.equal(boardReducer(opened, { type: 'detail:ok', requestId: 9, data: detail(), dropped: 0 }).detail.data, undefined);
  const filled = boardReducer(opened, { type: 'detail:ok', requestId: 1, data: detail(), dropped: 0 });
  assert.equal(filled.detail.data?.item.id, 't1');
  assert.equal(filled.view, 'detail');
});

function threadState(): BoardState {
  return reduce(
    initialBoardState(),
    { type: 'detail:open', requestId: 1, itemId: 't1' },
    {
      type: 'detail:ok',
      requestId: 1,
      data: detail({
        executions: [execution({ sessionId: 's1', title: '同名分工' }), execution({ sessionId: 's2', title: '同名分工' })],
      }),
      dropped: 0,
    },
    { type: 'thread:open', requestId: 2, itemId: 't1', sessionId: 's1' },
    { type: 'thread:ok', requestId: 2, data: thread({ sessionId: 's1', title: '同名分工' }) },
  );
}

test('Only the execution the user picked may fill the thread, never a same-named other entry', () => {
  const opened = reduce(
    initialBoardState(),
    { type: 'detail:open', requestId: 1, itemId: 't1' },
    { type: 'detail:ok', requestId: 1, data: detail({ executions: [execution({ sessionId: 's1' })] }), dropped: 0 },
    { type: 'thread:open', requestId: 2, itemId: 't1', sessionId: 's1' },
  );
  assert.equal(opened.view, 'thread');
  assert.equal(boardReducer(opened, { type: 'thread:ok', requestId: 2, data: thread({ sessionId: 's2', title: '同名分工' }) }).thread.data, undefined);
  assert.equal(boardReducer(opened, { type: 'thread:ok', requestId: 3, data: thread({ sessionId: 's1' }) }).thread.data, undefined);
  const filled = boardReducer(opened, { type: 'thread:ok', requestId: 2, data: thread({ sessionId: 's1' }) });
  assert.equal(filled.thread.data?.sessionId, 's1');
  // A thread for another task is refused outright.
  assert.equal(boardReducer(filled, { type: 'thread:open', requestId: 4, itemId: 't9', sessionId: 's1' }), filled);
});

test('Leaving a view drops its data and any answer still in flight', () => {
  let state = boardReducer(threadState(), { type: 'back:detail', requestId: 5 });
  assert.equal(state.view, 'detail');
  assert.equal(state.thread.data, undefined);
  assert.equal(state.thread.status, 'idle');
  assert.equal(boardReducer(state, { type: 'thread:ok', requestId: 2, data: thread({ sessionId: 's1' }) }).thread.data, undefined);
  state = boardReducer(state, { type: 'back:list', requestId: 6 });
  assert.equal(state.view, 'list');
  assert.equal(state.detail.data, undefined);
  assert.equal(state.detail.status, 'idle');
  assert.equal(boardReducer(state, { type: 'detail:ok', requestId: 1, data: detail(), dropped: 0 }).detail.data, undefined);
});

test('A new owner starts from nothing', () => {
  const state = boardReducer(threadState(), { type: 'reset', requestId: 9 });
  assert.equal(state.view, 'list');
  assert.equal(state.list.status, 'loading');
  assert.deepEqual(state.list.items, []);
  assert.equal(state.detail.data, undefined);
  assert.equal(state.thread.data, undefined);
  assert.deepEqual(boardReducer(state, { type: 'list:ok', requestId: 1, items: [item({ id: 'a' })], dropped: 0 }).list.items, []);
});

test('A background refresh never supersedes a pending read', () => {
  const pending = reduce(initialBoardState(), { type: 'detail:open', requestId: 1, itemId: 't1' });
  assert.equal(boardReducer(pending, { type: 'detail:refresh', requestId: 2 }), pending);
  const threadPending = reduce(
    pending,
    { type: 'detail:ok', requestId: 1, data: detail({ executions: [execution({ sessionId: 's1' })] }), dropped: 0 },
    { type: 'thread:open', requestId: 2, itemId: 't1', sessionId: 's1' },
  );
  assert.equal(boardReducer(threadPending, { type: 'thread:refresh', requestId: 3 }), threadPending);
  const ready = boardReducer(threadPending, { type: 'thread:ok', requestId: 2, data: thread({ sessionId: 's1', title: '旧' }) });
  const refreshing = boardReducer(ready, { type: 'thread:refresh', requestId: 4 });
  assert.equal(refreshing.thread.refreshing, true);
  assert.equal(refreshing.thread.data?.title, '旧');
  assert.equal(boardReducer(refreshing, { type: 'thread:ok', requestId: 4, data: thread({ sessionId: 's1', title: '新' }) }).thread.data?.title, '新');
});

test('A failed detail read drops its thread as well', () => {
  const state = reduce(threadState(), { type: 'detail:refresh', requestId: 7 }, { type: 'detail:fail', requestId: 7, message: '已不在可见范围' });
  assert.equal(state.view, 'detail');
  assert.equal(state.detail.data, undefined);
  assert.equal(state.thread.data, undefined);
  assert.equal(state.detail.message, '已不在可见范围');
});

test('The list region is 任务面板 and every task row is one focusable button', () => {
  const html = renderToStaticMarkup(
    createElement(BoardListView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      items: [
        item({ id: 'p1-' + SECRET, phase: 'planning', statusLabel: '待决定', title: '竞品调研', owner: '调研员', executionCount: 0 }),
        item({ id: 'd1-' + SECRET, phase: 'done', statusLabel: '已完成', title: '评审材料', owner: '编辑', executionCount: 2 }),
      ],
      actions: createElement('div', { className: 'pi-board-toolbar' }, '新建事项'),
      onOpenDetail: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /aria-label="任务面板"/);
  // The title leads, and the list's own entries sit right under it.
  assert.ok(html.indexOf('>任务面板</h2>') >= 0 && html.indexOf('>任务面板</h2>') < html.indexOf('pi-board-toolbar'));
  assert.match(html, /新建事项/);
  // The unfinished group stays out of the way while it has nothing to show.
  assert.doesNotMatch(html, /aria-label="已结束 · 未完成"/);
  assert.match(html, /aria-label="查看任务详情：竞品调研"/);
  assert.match(html, /aria-label="查看任务详情：评审材料"/);
  assert.equal((html.match(/class="pi-board-row"/g) ?? []).length, 2);
  assert.match(html, /规划中/);
  assert.match(html, /进行中/);
  assert.match(html, /已完成/);
  assert.match(html, /待决定/);
  assert.match(html, /负责人/);
  assert.match(html, /最近更新/);
  // An empty group stays a short line and never offers a row.
  assert.match(html, /无/);
  assert.doesNotMatch(html, new RegExp(SECRET));
});

test('An empty board and a failed read are different states', () => {
  const empty = renderToStaticMarkup(
    createElement(BoardListView, { status: 'ready', refreshing: false, dropped: 0, message: '', items: [], onOpenDetail: () => {}, onRetry: () => {} }),
  );
  assert.match(empty, /暂无委托/);
  assert.equal((empty.match(/class="pi-board-row"/g) ?? []).length, 0);
  const failed = renderToStaticMarkup(
    createElement(BoardListView, { status: 'error', refreshing: false, dropped: 0, message: '进度暂时无法读取', items: [], onOpenDetail: () => {}, onRetry: () => {} }),
  );
  assert.match(failed, /role="alert"/);
  assert.match(failed, /重新读取/);
  assert.doesNotMatch(failed, /暂无委托/);
});

test('A planning task without an execution explains itself and offers no fake entry', () => {
  const html = renderToStaticMarkup(
    createElement(BoardDetailView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      data: detail({ item: item({ id: 'p1', phase: 'planning', title: '竞品调研', statusLabel: '待决定' }), goal: '摸清三家竞品', summary: '', executions: [] }),
      onBack: () => {},
      onOpenThread: () => {},
      onOpenFile: () => {},
      onCloseSnapshot: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /aria-label="任务详情"/);
  assert.match(html, /返回任务面板/);
  assert.match(html, /这个任务还在规划中，还没有执行会话。/);
  assert.doesNotMatch(html, /查看执行会话/);
  assert.match(html, /<dt>状态<\/dt>/);
  assert.doesNotMatch(html, /真实状态/);
  // 规划中 says more than 待决定, so the phase row stays.
  assert.match(html, /<dt>阶段<\/dt>/);
  assert.match(html, /摸清三家竞品/);
  assert.match(html, /暂无进展记录/);
});

test('A phase that only repeats the status is not shown twice', () => {
  const html = renderToStaticMarkup(
    createElement(BoardDetailView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      data: detail({ item: item({ id: 'd1', phase: 'done', statusLabel: '已完成', title: '评审材料' }), executions: [] }),
      onBack: () => {},
      onOpenThread: () => {},
      onOpenFile: () => {},
      onCloseSnapshot: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /<dt>状态<\/dt>/);
  assert.doesNotMatch(html, /<dt>阶段<\/dt>/);
});

test('交付汇报入口区分失败和部分完成', () => {
  const data = parseDetail(detail({
    item: item({ id: 't1', phase: 'closed', statusLabel: '未成功结束' }),
    reports: [
      { id: 'failed-report', at: 25, outcome: 'failed', files: [] },
      { id: 'partial-report', at: 15, outcome: 'partial', files: [] },
    ],
  }))?.detail;
  const html = renderToStaticMarkup(createElement(BoardDetailView, {
    status: 'ready', refreshing: false, dropped: 0, message: '', data,
    onBack: () => {}, onOpenThread: () => {}, onOpenFile: () => {}, onOpenReport: () => {},
    onCloseSnapshot: () => {}, onRetry: () => {},
  }));
  assert.deepEqual(data?.reports?.map((report) => report.id), ['failed-report', 'partial-report']);
  assert.match(html, /查看交付汇报 · 未完成/);
  assert.match(html, /查看交付汇报 · 部分完成/);
  assert.doesNotMatch(html, /交付汇报 · 已完成|打开第/);
});

test('The unfinished group shows only when a task really ended without completing', () => {
  const html = renderToStaticMarkup(
    createElement(BoardListView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      items: [item({ id: 'f1', phase: 'done', statusLabel: '执行失败', title: '失败任务' })],
      onOpenDetail: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /aria-label="已结束 · 未完成"/);
  assert.match(html, /aria-label="规划中"/);
  assert.match(html, /aria-label="进行中"/);
  assert.match(html, /aria-label="已完成"/);
  assert.match(html, /aria-label="查看任务详情：失败任务"/);
});

test('Every execution is its own entry, and only a pinned version offers a snapshot', () => {
  const html = renderToStaticMarkup(
    createElement(BoardDetailView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      data: detail({
        item: item({ id: 't1', title: '评审材料', phase: 'active', statusLabel: '执行中' }),
        executions: [
          execution({ sessionId: 's1', title: '同名分工', updated: 20, files: [{ path: 'out/report.md', version: 'v1' }, { path: 'out/notes.md', version: '' }] }),
          execution({ sessionId: 's2', title: '同名分工', updated: 10, files: [] }),
        ],
      }),
      onBack: () => {},
      onOpenThread: () => {},
      onOpenFile: () => {},
      onCloseSnapshot: () => {},
      onRetry: () => {},
    }),
  );
  assert.equal((html.match(/aria-label="查看执行会话：同名分工"/g) ?? []).length, 2);
  // Each execution row reads as a link: a decorative chevron, hidden from assistive tech.
  assert.equal((html.match(/class="pi-board-row is-link"/g) ?? []).length, 2);
  assert.equal((html.match(/class="pi-board-row-go"/g) ?? []).length, 2);
  assert.match(html, /aria-label="查看成果快照：report.md"/);
  assert.match(html, /没有可检视的版本快照/);
  assert.doesNotMatch(html, /aria-label="查看成果快照：notes.md"/);
  // A failed execution keeps its own explicit status and never reads as done.
  const failed = renderToStaticMarkup(
    createElement(BoardDetailView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      data: detail({ executions: [execution({ sessionId: 's3', title: '失败分工', statusLabel: '执行失败' })] }),
      onBack: () => {},
      onOpenThread: () => {},
      onOpenFile: () => {},
      onCloseSnapshot: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(failed, /执行失败/);
  assert.doesNotMatch(failed, /tone-done/);
});

test('The thread stays inside the board and prints execution text as text', () => {
  const html = renderToStaticMarkup(
    createElement(BoardThreadView, {
      status: 'ready',
      refreshing: false,
      message: '',
      data: thread({
        sessionId: 's1-' + SECRET,
        title: '执行会话一',
        truncated: true,
        messages: [
          message({ id: 'm1-' + SECRET, role: 'user', text: '<img src=x onerror=alert(1)>' }),
          message({ id: 'm2', role: 'assistant', agentName: '调研员', text: '已完成初稿' }),
        ],
      }),
      onBackToList: () => {},
      onBackToDetail: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /aria-label="执行会话内容"/);
  assert.match(html, /返回任务面板/);
  assert.match(html, /返回任务详情/);
  assert.match(html, /调研员/);
  assert.match(html, /你/);
  assert.match(html, /内容较长，只显示最近的部分。/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, new RegExp(SECRET));
});

test('Personal context binds to the assistant; scope switches name the session the user picked', () => {
  assert.deepEqual(personalMutationRequest('owner-1', { op: 'add', text: '核对发票' }), {
    sessionId: 'owner-1',
    ownerId: 'owner-1',
    op: 'add',
    text: '核对发票',
  });
  assert.deepEqual(personalMutationRequest('owner-1', { op: 'openFile', sourceId: 's1', version: 'v1' }), {
    sessionId: 'owner-1',
    ownerId: 'owner-1',
    op: 'openFile',
    sourceId: 's1',
    version: 'v1',
  });
  assert.equal(personalMutationRequest('owner-1', { op: 'project', enabled: true }), undefined);
  assert.equal(personalMutationRequest('owner-1', { op: 'exclude', excluded: true }), undefined);
  assert.equal(personalMutationRequest('', { op: 'add', text: 'x' }), undefined);
  assert.deepEqual(scopeMutationRequest('owner-1', 's1', { op: 'project', enabled: true }), {
    sessionId: 's1',
    ownerId: 'owner-1',
    op: 'project',
    enabled: true,
  });
  assert.deepEqual(scopeMutationRequest('owner-1', 's1', { op: 'exclude', excluded: true }), {
    sessionId: 's1',
    ownerId: 'owner-1',
    op: 'exclude',
    excluded: true,
  });
  assert.equal(scopeMutationRequest('owner-1', '', { op: 'exclude', excluded: true }), undefined);
  assert.equal(scopeMutationRequest('', 's1', { op: 'exclude', excluded: true }), undefined);
});

const entryRuns = detail({
  item: item({ id: 't1', title: '评审材料', phase: 'active', statusLabel: '执行中' }),
  executions: [
    execution({ sessionId: 's1', title: '同名分工', files: [{ path: 'out/report.md', version: 'v1' }] }),
    execution({ sessionId: 's2', title: '同名分工', files: [{ path: 'out/notes.md', version: 'v2' }] }),
  ],
});

function flowHarness(answer: BoardDetail | undefined, over: Partial<EntryDeps> = {}) {
  const calls: string[] = [];
  const deps: EntryDeps = {
    readDetail: async (itemId) => {
      calls.push('read:' + itemId);
      return answer;
    },
    openThread: (sessionId) => calls.push('thread:' + sessionId),
    openSnapshot: (sourceId, path, version) => calls.push('snapshot:' + sourceId + '|' + path + '@' + version),
    refuse: (message) => calls.push('refuse:' + message),
    alive: () => true,
    ...over,
  };
  return { deps, calls };
}

test('An entry request number is consumed once', () => {
  const entry: BoardEntry = { itemId: 't1', request: 7 };
  assert.equal(entryIsNew(undefined, entry), true);
  assert.equal(entryIsNew(7, entry), false);
  assert.equal(entryIsNew(7, { ...entry, request: 8 }), true);
  assert.equal(entryIsNew(undefined, undefined), false);
});

test('A matching session may open its thread; a same-named other entry never does', async () => {
  assert.deepEqual(entryFollowUp({ itemId: 't1', sessionId: 's2', request: 1 }, entryRuns), { kind: 'thread', sessionId: 's2' });
  assert.deepEqual(entryFollowUp({ itemId: 't1', sessionId: 's9', request: 1 }, entryRuns), { kind: 'none', reason: 'no-session' });
  const exact = flowHarness(entryRuns);
  await runEntryFlow({ itemId: 't1', sessionId: 's1', request: 2 }, 2, exact.deps);
  assert.deepEqual(exact.calls, ['read:t1', 'thread:s1']);
  const mismatch = flowHarness(entryRuns);
  await runEntryFlow({ itemId: 't1', sessionId: 's9', request: 3 }, 3, mismatch.deps);
  assert.deepEqual(mismatch.calls, ['read:t1', 'refuse:' + (entryRefusalMessage('no-session') ?? '')]);
});

test('A version opens only the exact file of that item, and says so when it cannot', async () => {
  assert.deepEqual(entryFollowUp({ itemId: 't1', version: 'v2', request: 1 }, entryRuns), {
    kind: 'snapshot',
    sourceId: 's2',
    path: 'out/notes.md',
    version: 'v2',
    name: 'notes.md',
  });
  assert.deepEqual(entryFollowUp({ itemId: 't1', version: 'v9', request: 1 }, entryRuns), { kind: 'none', reason: 'no-file' });
  assert.deepEqual(entryFollowUp({ itemId: 't1', sessionId: 's9', version: 'v1', request: 1 }, entryRuns), { kind: 'none', reason: 'no-session' });
  // A version that exists only in another session is never reached from this one.
  assert.deepEqual(entryFollowUp({ itemId: 't1', sessionId: 's1', version: 'v2', request: 1 }, entryRuns), { kind: 'none', reason: 'no-file' });
  const ambiguous = detail({
    executions: [execution({ sessionId: 's1', files: [{ path: 'out/a.md', version: 'v1' }, { path: 'out/b.md', version: 'v1' }] })],
  });
  assert.deepEqual(entryFollowUp({ itemId: 't1', version: 'v1', request: 1 }, ambiguous), { kind: 'none', reason: 'ambiguous-file' });
  const opened = flowHarness(entryRuns);
  await runEntryFlow({ itemId: 't1', version: 'v1', request: 2 }, 2, opened.deps);
  assert.deepEqual(opened.calls, ['read:t1', 'snapshot:s1|out/report.md@v1']);
});

test('Nothing opens before the detail authorizes it, and a late answer never jumps back', async () => {
  const refused = flowHarness(undefined);
  await runEntryFlow({ itemId: 't1', sessionId: 's1', request: 1 }, 1, refused.deps);
  assert.deepEqual(refused.calls, ['read:t1']);
  // The user went back, opened another task, or the owner changed while the read was in flight.
  const late = flowHarness(entryRuns, { alive: () => false });
  await runEntryFlow({ itemId: 't1', sessionId: 's1', request: 2 }, 2, late.deps);
  assert.deepEqual(late.calls, ['read:t1']);
  const foreign = flowHarness(detail({ item: item({ id: 't2' }) }));
  await runEntryFlow({ itemId: 't1', sessionId: 's1', request: 3 }, 3, foreign.deps);
  assert.deepEqual(foreign.calls, ['read:t1']);
  // A reference without a session or a version only opens the detail.
  const plain = flowHarness(entryRuns);
  await runEntryFlow({ itemId: 't1', request: 4 }, 4, plain.deps);
  assert.deepEqual(plain.calls, ['read:t1']);
  // The thread is requested only after the authorized read answered.
  const order = flowHarness(entryRuns);
  await runEntryFlow({ itemId: 't1', sessionId: 's1', request: 5 }, 5, order.deps);
  assert.deepEqual(order.calls, ['read:t1', 'thread:s1']);
});

test('A refused follow-up says so, and the detail stays', () => {
  assert.match(entryRefusalMessage('no-session') ?? '', /未打开执行会话/);
  assert.match(entryRefusalMessage('no-file') ?? '', /未展示成果快照/);
  assert.match(entryRefusalMessage('ambiguous-file') ?? '', /无法确认/);
  assert.equal(entryRefusalMessage('detail-only'), undefined);
  const html = renderToStaticMarkup(
    createElement(BoardDetailView, {
      status: 'ready',
      refreshing: false,
      dropped: 0,
      message: '',
      notice: '未展示成果快照：这项任务里没有该版本的成果。',
      data: detail({ item: item({ id: 't1', title: '评审材料' }) }),
      onBack: () => {},
      onOpenThread: () => {},
      onOpenFile: () => {},
      onCloseSnapshot: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /role="status"/);
  assert.match(html, /未展示成果快照/);
  assert.match(html, /aria-label="任务详情"/);
});

test('交接记录只允许打开同一事项内确实收到并可见的前置版本',()=>{
  const source=execution({sessionId:'source-session',title:'数据来源'});
  const destination=execution({sessionId:'dest-session',title:'整理清单'});
  const file={version:'v1',path:'input.csv',sessionId:source.sessionId};
  const report={id:'transfer',at:3,files:[file],transfers:[{...file,consumerId:destination.taskId}]};
  const data=parseDetail(detail({executions:[source,destination],reports:[report]}))?.detail;
  const html=renderToStaticMarkup(createElement(BoardDetailView,{
    status:'ready',refreshing:false,dropped:0,message:'',data,
    onBack:()=>{},onOpenThread:()=>{},onOpenFile:()=>{},onOpenReport:()=>{},onCloseSnapshot:()=>{},onRetry:()=>{},
  }));
  assert.match(html,/查看整理清单收到的input\.csv，来自数据来源/);
  for (const patch of [{version:'v2'},{consumerId:source.taskId},{consumerId:'other'},{sessionId:'hidden'}]){
    const forged={...report,transfers:[{...report.transfers[0],...patch}]};
    const parsed=parseDetail(detail({executions:[source,destination],reports:[forged]}))?.detail;
    assert.equal(parsed?.reports,undefined);
  }
});

test('local details show the associated execution, escaped draft and independently verified receipt', () => {
  const activity = {
    state: 'sent', at: 100, label: '模拟收件箱已回执', detail: '日报', local: {
      intent: 'simulate' as const, taskId: 'writer', recipient: 'reader@friend.invalid',
      body: '<正文>\n只在本机', version: 'a'.repeat(64), note: '已核实模拟收件人、主题和正文与本版草稿一致。',
      receipt: { id: 'receipt-1', received: 99 },
    },
  };
  const data = parseDetail(detail({
    executions: [execution({ sessionId: 'work', taskId: 'writer', title: '准备日报' })],
    activities: [activity, { ...activity, local: { ...activity.local, taskId: 'hidden', body: '隐藏正文' } }],
  }))?.detail;
  const html = renderToStaticMarkup(createElement(BoardDetailView, {
    status: 'ready', refreshing: false, dropped: 0, message: '', data,
    onBack: () => {}, onOpenThread: () => {}, onOpenFile: () => {}, onOpenReport: () => {},
    onCloseSnapshot: () => {}, onRetry: () => {},
  }));
  assert.match(html, /关联分工.*准备日报/);
  assert.match(html, /reader@friend.invalid/);
  assert.match(html, /模拟收件人.*reader@friend.invalid.*本机模拟/);
  assert.match(html, /&lt;正文&gt;/);
  assert.match(html, /版本 a{12}/);
  assert.match(html, /回执 receipt-1/);
  assert.doesNotMatch(html, /隐藏正文|查看回执/);
});

test('local report links distinguish saved drafts, closed outcomes and verified receipts', () => {
  const render = (state: 'draft' | 'unchecked' | 'cancelled' | 'sent') => {
    const data = parseDetail(detail({ activities: [{
      state, at: 102, label: '本地记录', reportId: 'local-delivery-record', local: {
        intent: state === 'draft' ? 'draft' : 'simulate', recipient: 'reader@friend.invalid',
        body: '演练内容', version: 'a'.repeat(64), note: '仅限本机',
        ...(state === 'sent' && { receipt: { id: 'receipt-1', received: 101 } }),
      },
    }] }))?.detail;
    return renderToStaticMarkup(createElement(BoardDetailView, {
      status: 'ready', refreshing: false, dropped: 0, message: '', data,
      onBack: () => {}, onOpenThread: () => {}, onOpenFile: () => {}, onOpenReport: () => {},
      onCloseSnapshot: () => {}, onRetry: () => {},
    }));
  };
  assert.match(render('sent'), /查看回执<\/button>/);
  for (const state of ['draft', 'cancelled', 'unchecked'] as const) {
    const html = render(state);
    assert.doesNotMatch(html, /查看回执/);
    assert.match(html, state === 'draft' ? /查看草稿<\/button>/ : /查看处理结果<\/button>/);
  }
});

test('uncertain local simulation offers readback or ending the wait, never another approval', () => {
  const card: PersonalDecision = {
    id: 'decision', token: 'private-token', title: '本地投递', detail: '预览', choices: [],
    state: 'uncertain', canCheck: true, canStopChecking: true,
  };
  const render = (decision: PersonalDecision) => renderToStaticMarkup(createElement(DecisionCards, {
    decisions: [decision], submit: async () => ({ status: 'resolved' as const }),
  }));
  const html = render(card);
  assert.match(html, /核对结果/);
  assert.match(html, /结束等待/);
  assert.match(html, /提交结果待核实/);
  assert.doesNotMatch(html, /提交决定|拒绝|private-token/);
  assert.doesNotMatch(render({ ...card, canStopChecking: false }), /结束等待/);
});

test('Personal candidate references require a Work link and an unambiguous, supported receipt', () => {
  const valid = {messageId:'receipt-1',state:'retained',count:4,at:100};
  const parse = (candidates: unknown, workToken: unknown = 'grant') =>
    parseDetail({...detail(),executions:[{...execution({sessionId:'source'}),workToken,candidates}]})!.detail.executions[0];
  assert.deepEqual(parse([{...valid, path:'/private/restore',body:'hidden',sessionId:'another'}]).candidates,[valid]);
  for (const candidates of [null,{},[],[null,1,'invalid'],[valid,{...valid,count:2}],
    ...[{messageId:''},{messageId:'../untrusted'},{messageId:'a\\b'}, {state:'integrated'}, {state:'unknown'},
      {count:0},{count:1.2},{at:Infinity},{at:0},{at:Number.MAX_SAFE_INTEGER}].map(change=>[{...valid,...change}])]) {
    const run = parse(candidates);
    assert.equal(run.sessionId,'source');
    assert.equal(run.candidates,undefined);
  }
  for (const token of ['',null,'bad token',{}]) assert.equal(parse([valid],token).candidates,undefined);
  const many = Array.from({length:10},(_,i) => ({...valid,messageId:'m'+i,at:i+1}));
  assert.deepEqual(parse(many).candidates?.map(c=>c.at),[10,9,8,7,6,5,4,3]);
});

test('Personal detail offers a collapsed, optional project review, independent of reports and decisions', async () => {
  const styles = registerHooks({
    load(url,context,next) {
      return url.endsWith('.css') ? {format:'module',source:'',shortCircuit:true} : next(url,context);
    },
  });
  const { PersonalCandidateActions } = await import('../src/pi/renderer/PersonalTaskBoard')
    .finally(() => styles.deregister());
  const receipt = {messageId:'private-message',state:'conflict',count:2,at:1700000000000};
  const source = {
    ...execution({sessionId:'private-source',title:'准备 <PDF>',statusLabel:'执行失败'}),workToken:'private-grant',
    candidates:[{...receipt,recovery:'/private/restore',text:'hidden source'}],
  };
  const check = {
    ...execution({sessionId:'private-check',title:'独立复核',statusLabel:'已停止'}),workToken:'private-other',
    candidates:[{...receipt,state:'retained',at:receipt.at+1,count:3}],
  };
  const selected: string[][] = [];
  const render = (executions: unknown[], allowWork = true) => {
    const data = parseDetail({...detail(), executions})!.detail;
    return renderToStaticMarkup(createElement(BoardDetailView,{
      status:'ready',refreshing:false,dropped:0,message:'',data,
      onBack:()=>{},onOpenThread:()=>{},onOpenFile:()=>{},onCloseSnapshot:()=>{},onRetry:()=>{},
      onOpenWork:allowWork ? () => {} : undefined,
      candidateActions:({sessionId,messageId}) => {
        selected.push([sessionId,messageId]);
        return createElement(PersonalCandidateActions,{sessionId,messageId});
      },
    }));
  };
  const html = render([source,check]);
  assert.match(html,/<details class="pi-board-candidates"><summary>保留的项目改动<\/summary>/);
  assert.match(html,/回执 1 · 独立复核[\s\S]*已保留候选 · 3 项改动[\s\S]*回执 2 · 准备 &lt;PDF&gt;[\s\S]*写回冲突 · 2 项改动/);
  assert.match(html,/写回后仍需复验，原交付记录不变/);
  assert.equal((html.match(/核对处理进度/g) ?? []).length,2);
  assert.deepEqual(selected,[['private-check','private-message'],['private-source','private-message']]);
  assert.doesNotMatch(html,/private-|hidden source|\/private\/|待我处理|确认合并|确认保存副本|<dialog|刷新核对|继续审阅|复验请求追加|交付汇报|可见成果/);
  selected.length=0;
  for (const empty of [render([source],false),render([{...source,workToken:undefined}]),
    render([{...source,candidates:[]}]),render([{...source,candidates:[{...receipt,state:'integrated'}]}])]) {
    assert.doesNotMatch(empty,/保留的项目改动|核对处理进度/);
    assert.match(empty,/查看执行会话/);
  }
  assert.deepEqual(selected,[]);
  const many = Array.from({length:8},(_,i)=>({...receipt,messageId:'old-'+i,at:receipt.at-i}));
  render([{...source,candidates:many},check]);
  assert.equal(selected.length,8);
  assert.deepEqual(selected[0],['private-check','private-message']);
  assert.deepEqual(selected.at(-1),['private-source','old-6']);
});
