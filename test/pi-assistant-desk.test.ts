import assert from 'node:assert/strict';
import test from 'node:test';
import type { MatterRecord, Task } from '../src/pi/shared';
import {
  reportCards,
  fileVersionLabel,
  groupTasksByMatter,
  matterMatchesSearch,
  matterLabel,
  matterRecord,
  resolveTaskFile,
  taskDeliveries,
  taskFileVersions,
  taskRunLabel,
  textMetrics,
  type TaskFile,
  type TaskRun,
} from '../src/pi/renderer/assistant-desk';

function task(id: string, extra: Partial<Task> & { matterId?: string; delegationId?: string } = {}): Task {
  return {
    id,
    title: id,
    topic: '青叶事项',
    goal: '',
    sessionId: `session-${id}`,
    workspace: '/project',
    status: 'done',
    summary: '',
    created: 1,
    updated: 1,
    takeover: false,
    pending: [],
    files: [],
    runs: [],
    ...extra,
  } as Task;
}
const delivery = (sessionId: string, version: string, at: number, path = 'note.md'): TaskFile => ({
  sessionId,
  version,
  at,
  path,
});

test('same matter identity groups tasks; equal topic and legacy tasks remain independent', () => {
  const groups = groupTasksByMatter([
    task('handoff', { matterId: 'matter-1' }),
    task('note', { matterId: 'matter-1' }),
    task('same-topic', { matterId: 'matter-2' }),
    task('legacy'),
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((group) => group.tasks.map((t) => t.id)),
    [['handoff', 'note'], ['same-topic'], ['legacy']],
  );
});

test('explicit matter records retain empty matters, exact task identities and independent legacy tasks', () => {
  const empty: MatterRecord = {
    id: 'empty',
    title: '筹备读书会',
    goal: '整理议程',
    projects: ['/work/Library'],
    references: [{ name: '议程初稿.md', bytes: 24 }],
    created: 1,
    updated: 10,
  };
  const created: MatterRecord = { ...empty, id: 'matter-1', title: '事项名称', updated: 20 };
  const child = task('child', { matterId: created.id, topic: '助理起的标题', updated: 30 });
  const legacy = task(created.id, { topic: created.title, updated: 5 });
  const groups = groupTasksByMatter([child, legacy, child], [empty, created, created]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].title, created.title);
  assert.equal(groups[0].updated, child.updated);
  assert.deepEqual(groups[0].tasks, [child]);
  assert.equal(groups[1].record, empty);
  assert.deepEqual(groups[1].tasks, []);
  assert.equal(groups[1].updated, empty.updated);
  assert.deepEqual(groups[2].tasks, [legacy]);
  assert.equal(groups[2].record, undefined);
  assert.notEqual(groups[2].key, groups[0].key);
  assert.ok(matterMatchesSearch(groups[1], '读书会 Library 议程初稿.md 整理议程'));
  assert.ok(matterMatchesSearch(groups[0], '助理起的标题'));
  assert.ok(!matterMatchesSearch(groups[2], '议程初稿.md'));
});

test('duplicate matter labels use the first distinct task, independent of activity and pin ordering', () => {
  const a = task('a', { matterId: 'one', topic: '团队周报', title: '技术进展' });
  const b = task('b', { matterId: 'two', topic: '团队 周报', title: '签约情况', created: 2 });
  const c = task('c', { matterId: 'two', topic: b.topic, title: '另一次核对', created: 3 });
  const other = task('d', { matterId: 'third', topic: '项目计划' });
  const groups = groupTasksByMatter([c, b, a, other]);
  const labels = (rows: typeof groups) => Object.fromEntries(rows.map((g) => [g.key, matterLabel(g)]));
  assert.deepEqual(labels(groups), {
    'matter:one': '团队周报 · 技术进展',
    'matter:two': '团队 周报 · 签约情况',
    'matter:third': '项目计划',
  });
  assert.deepEqual(
    labels(groupTasksByMatter([{ ...a, updated: 4 }, b, { ...c, updated: 88 }, other])),
    labels(groups),
  );
  const one = groups.find((g) => g.id === 'one')!;
  assert.equal(matterRecord(one, []).title, '团队周报');
  assert.ok(matterMatchesSearch(one, matterLabel(one)));
  assert.equal(groupTasksByMatter([a])[0].hint, undefined);
});

test('equivalent matter and task names stay distinct without exposing IDs, goals or private paths', () => {
  const a = task('a-secret', { topic: 'AI 周报', title: '读书笔记', created: 2, goal: '私密备注' });
  const b = task('b-secret', { topic: 'ＡＩ周报', title: a.title, created: 1 });
  const empty: MatterRecord = {
    id: 'secret',
    title: 'ai周报',
    created: 3,
    updated: 20,
    goal: '私密记录',
    references: [],
    projects: ['/private'],
  };
  const projected = groupTasksByMatter([a, b], [empty]);
  assert.deepEqual(
    projected.map((g) => g.hint),
    ['第 3 项', '第 2 项 · 读书笔记', '第 1 项 · 读书笔记'],
  );
  assert.ok(projected.every((g) => !/secret|私密|private/.test(matterLabel(g))));
  assert.deepEqual(
    groupTasksByMatter([b, a], [empty]).map((g) => g.hint),
    ['第 3 项', '第 1 项 · 读书笔记', '第 2 项 · 读书笔记'],
  );
});

test('editing a task-derived matter uses real metadata and only available linked projects', () => {
  const first = task('old', {
    matterId: 'legacy-matter',
    title: '旧任务',
    goal: '实际目标',
    created: 2,
    updated: 10,
  });
  const [single] = groupTasksByMatter([first]);
  assert.deepEqual(matterRecord(single, ['/project']), {
    id: 'legacy-matter',
    title: first.topic,
    goal: first.goal,
    projects: ['/project'],
    references: [],
    created: 2,
    updated: 10,
  });
  const next = task('new', {
    matterId: 'legacy-matter',
    workspace: '/temporary',
    goal: '核对资料',
    created: 5,
    updated: 20,
  });
  const [multiple] = groupTasksByMatter([first, next]);
  assert.equal(matterRecord(multiple, ['/project']).goal, '实际目标\n核对资料');
  assert.deepEqual(matterRecord(multiple, ['/project']).projects, ['/project']);
  assert.equal(matterRecord(multiple, ['/project']).updated, 20);
});

test('opening an old file keeps its exact version while newly delivered files change latest status', () => {
  const v1 = delivery('session-note', 'v1', 10);
  const v2 = delivery('session-note', 'v2', 20);
  const v3 = delivery('session-note', 'v3', 30);
  const note = task('note', { files: [v2, v1] });
  assert.equal(taskDeliveries(note).length, 1);
  assert.equal(fileVersionLabel(v2, taskFileVersions(note, 'note.md')), '最新交付 · 第 2 版');
  const opened = { taskId: note.id, ...v2 };
  const revised = { ...note, files: [v3, v2, v1] };
  const sameVersion = resolveTaskFile(revised, opened);
  assert.equal(sameVersion, v2);
  assert.equal(fileVersionLabel(v2, taskFileVersions(revised, 'note.md')), '历史交付 · 第 2 版');
  const other = task('handoff', { files: [delivery('session-handoff', 'v2', 20)] });
  assert.equal(resolveTaskFile(other, opened), undefined);
  assert.equal(resolveTaskFile(revised, { ...opened, sessionId: 'session-handoff' }), undefined);
  const legacy = { ...v1, version: undefined };
  assert.equal(fileVersionLabel(legacy, [v3, legacy]), '历史记录 · 未存快照');
});

test('character metrics count spaces, preserve internal newlines and ignore terminal line endings', () => {
  assert.deepEqual(textMetrics('小周，请跟进 A2 搜索联调。\n'), { characters: 15, lines: 1 });
  assert.deepEqual(textMetrics('a b\r\nc \r\n\n'), { characters: 7, lines: 2 });
  assert.deepEqual(textMetrics('😀 \n'), { characters: 2, lines: 1 });
  assert.deepEqual(textMetrics('\n'), { characters: 0, lines: 0 });
});

test('one-off executions and missed scheduled periods have accurate labels', () => {
  const first: TaskRun = {
    id: 'first',
    sessionId: 'session-note',
    at: 1,
    status: 'done',
    summary: '',
    delegationId: 'd1',
  };
  const revision: TaskRun = { ...first, id: 'revision', at: 2, delegationId: 'd2' };
  const missed: TaskRun = { ...first, id: 'missed', at: 3, status: 'missed', missedCount: 3 };
  const manual: TaskRun = { ...first, id: 'manual', at: 4, kind: 'manual' };
  const once = task('note', { runs: [revision, first] });
  assert.equal(taskRunLabel(once, first), '首次执行');
  assert.equal(taskRunLabel(once, revision), '修订 · 第 2 次执行');
  const schedule = task('note', { schedule: '每天', runs: [manual, missed, first] });
  assert.equal(taskRunLabel(schedule, missed), '错过 3 期');
  assert.equal(taskRunLabel(schedule, manual), '手动补跑 · 第 2 次执行');
});

test('review cards pin same-name documents to real receipts without repeating on inspection or rebinding to a new run', () => {
  const a = task('A', {
    files: [
      { ...delivery('session-A', 'v3', 30), runId: 'new' },
      { ...delivery('session-A', 'v2', 20), runId: 'old' },
      { ...delivery('session-A', 'v1', 10), runId: 'old' },
    ],
  });
  const make = (id: string, tool: string, runId: string, at: number) => ({
    role: 'tool' as const,
    id,
    tool,
    at,
    text: JSON.stringify({ taskId: a.id, sessionId: a.sessionId, status: 'done', runId }),
  });
  const answer = (id: string, at: number) => ({ role: 'assistant' as const, id, text: '已核对', at });
  const map = reportCards(
    [
      make('inspect', 'task_inspect', 'old', 21),
      answer('status', 21),
      make('one', 'task_review', 'old', 22),
      answer('result', 23),
      make('replayed', 'task_review', 'old', 23),
      answer('duplicate', 24),
      make('two', 'task_review', 'new', 32),
      answer('revision', 33),
    ],
    [a],
  );
  assert.equal(map.size, 2);
  assert.deepEqual(
    map.get('result')?.[0].files.map((f) => f.version),
    ['v2'],
  );
  assert.deepEqual(
    map.get('revision')?.[0].files.map((f) => f.version),
    ['v3'],
  );
});

test('reading an existing deliverable during a correction keeps the version in the reviewed execution chain', () => {
  const a = task('note', {
    files: [
      { ...delivery('session-note', 'later', 90), runId: 'unrelated' },
      { ...delivery('session-note', 'proof', 10), runId: 'first' },
    ],
    runs: [
      {
        id: 'review',
        revisionOf: 'first',
        sessionId: 'session-note',
        at: 12,
        status: 'done',
        summary: 'verified',
      },
      { id: 'first', sessionId: 'session-note', at: 1, status: 'revised', summary: 'checking' },
    ],
  });
  const result = reportCards(
    [
      {
        role: 'tool',
        id: 'receipt',
        tool: 'task_review',
        at: 100,
        text: JSON.stringify({ taskId: a.id, sessionId: a.sessionId, runId: 'review', status: 'done' }),
      },
      { role: 'assistant', id: 'response', at: 101, text: '已核验' },
    ],
    [a],
  );
  assert.deepEqual(
    result.get('response')?.[0].files.map((f) => f.version),
    ['proof'],
  );
});
