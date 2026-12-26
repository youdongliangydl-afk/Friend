import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiCatalog } from '../src/pi/catalog';
import test, { type TestContext } from 'node:test';
import { deliveryDifferences, deliverySnapshot, deliverySources, textMetrics } from '../src/pi/delivery';
import { Manager } from '../src/pi/manager';
import type { PiHost } from '../src/pi/host';
import type { PiSchedule } from '../src/pi/schedule';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import type { Message, Session, Task } from '../src/pi/shared';

const initial = '来青榆读书会，一起读书吧，诚邀你报名参加。\n';
const revised = '欢迎报名青榆读书会！\n';
const makeFile = (version: string, runId: string, at: number, body: string, path = '邀请.md') => ({
  path,
  version,
  runId,
  at,
  sessionId: 'worker',
  ...textMetrics(body),
  snapshotAvailable: true,
});
const v1 = makeFile('v1', 'run1', 10, initial);
const v2 = makeFile('v2', 'run2', 20, revised);
const paperUrl = 'https://arxiv.org/abs/2510.22344v1';
const fetchReceipt: Message = {
  id: 'web',
  tool: 'fetch_url',
  text: '原始页面',
  role: 'tool',
  at: 5,
  httpStatus: 200,
  sources: [{ title: '论文', url: paperUrl }],
};
const task = (extra: Partial<Task> = {}): Task => ({
  id: 'invitation',
  title: '报名邀请',
  topic: '青榆读书会',
  matterId: 'matter',
  delegationId: 'delegation',
  status: 'review',
  summary: '',
  sessionId: 'worker',
  workspace: '/fixture',
  takeover: false,
  goal: '交付邀请',
  created: 1,
  updated: 2,
  pending: [],
  files: [v2, v1],
  runs: [
    { id: 'run2', at: 15, sessionId: 'worker', status: 'done', summary: '' },
    { id: 'run1', at: 1, sessionId: 'worker', status: 'review', summary: '' },
  ],
  ...extra,
});
const target = (file = v1) => ({ taskId: 'invitation', title: '报名邀请', file });

function fixture(t: TestContext, row: Task, current: string, messages: Message[]) {
  const root = mkdtempSync(join(tmpdir(), 'friend-review-'));
  const catalog = new PiCatalog(root);
  const db = catalog.db;
  db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
  db.prepare('INSERT INTO assignments VALUES(?,?)').run(
    row.id,
    JSON.stringify({ ...row, current, revisions: 0, authority: 0 }),
  );
  const owner = { id: 'owner', kind: 'assistant', status: 'idle' } as Session;
  const worker = { id: row.sessionId, kind: 'task', status: 'idle', workspace: row.workspace } as Session;
  catalog.save(owner);
  catalog.save(worker);
  const host = {
    catalog,
    config: { desktop: () => ({ assistantEnabled: true }) },
    currentRequestId: () => undefined,
    currentInput: () => undefined,
    pending: () => [],
    changed() {},
    view: () => ({ session: worker, messages, pending: [], tools: [] }),
  } as unknown as PiHost;
  const schedule = { describe: () => undefined } as unknown as PiSchedule;
  const manager = new Manager(host, schedule);
  const signal = new AbortController().signal;
  t.after(() => {
    manager.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = (name: string, args: Record<string, unknown>) =>
    manager.call(owner, name, { taskId: row.id, ...args }, signal);
  return {
    manager,
    call,
    inspect: (version?: string) => call('task_inspect', { version }),
    review: (summary: string) => call('task_review', { runId: current, verdict: 'done', summary }),
  };
}
const written = (file: typeof v1, after: string): Message => ({
  id: file.version,
  at: file.at,
  role: 'tool',
  applied: true,
  file: file.path,
  text: 'applied',
  after,
});

test('report and inspection preserve the actual version that was read, even when the report omits the version', async (t) => {
  const row = task();
  const file = written(v1, paperUrl.slice(0, -2));
  const f = fixture(t, row, 'run1', [fetchReceipt, file]);
  const expected = [{ version: 'web', title: '论文', url: paperUrl, citedBy: [] }];
  const inspected = (await f.inspect('v1')) as { readSources: unknown };
  assert.deepEqual(inspected.readSources, expected);
  const result = await f.review('实际来源见读取记录。');
  const messages: Message[] = [
    { role: 'tool', tool: 'task_review', id: 'r', at: 11, text: JSON.stringify(result) },
    { role: 'assistant', id: 'report', at: 12, text: '已完成。' },
  ];
  assert.deepEqual(reportCards(messages, [row]).get('report')?.[0].readSources, expected);
});

test('only a full URL from a successful fetch and a verified current file can count as cited', () => {
  const source = [
    fetchReceipt,
    { ...fetchReceipt, id: 'latest' },
    { ...fetchReceipt, id: 'bad', httpStatus: 500 },
    { ...fetchReceipt, id: 'fake', tool: 'academic_search' },
  ];
  for (const body of [
    paperUrl + '0',
    paperUrl + '?extra=1',
    paperUrl.slice(0, -2),
    'https://example.org/?to=' + paperUrl,
  ]) {
    assert.deepEqual(deliverySources([...source, written(v1, body)], [v1])[0].citedBy, []);
  }
  const pages = deliverySources(
    [...source, written(v1, '[来源](' + paperUrl + ')'), written(v2, paperUrl)],
    [v1],
  );
  assert.deepEqual(pages, [{ version: 'latest', title: '论文', url: paperUrl, citedBy: ['v1'] }]);
  assert.deepEqual(deliverySources([{ ...fetchReceipt, error: true }, written(v1, paperUrl)], [v1]), []);
  assert.deepEqual(
    deliverySources([...source, written(v1, paperUrl)], [{ ...v1, snapshotAvailable: false }])[0].citedBy,
    [],
  );
});

test('metrics are derived from the exact immutable 21-character snapshot, including punctuation', () => {
  assert.deepEqual(textMetrics(initial), { characters: 21, lines: 1 });
  assert.deepEqual(textMetrics(revised), { characters: 10, lines: 1 });
  const verified = deliverySnapshot({ ...v1, characters: 20 }, [written(v1, initial), written(v2, revised)]);
  assert.equal(verified.characters, 21);
  const unknown = deliverySnapshot(v1, [{ ...written(v1, initial), after: undefined }]);
  assert.equal(unknown.snapshotAvailable, false);
  assert.equal(unknown.characters, undefined);
});

test('only direct attributable exact length claims are compared with snapshot metrics', () => {
  const actual = deliveryDifferences('报名邀请共20字，2行。', [target()]);
  assert.deepEqual(
    actual.map((d) => [d.metric, d.reported, d.actual]),
    [
      ['characters', 20, 21],
      ['lines', 2, 1],
    ],
  );
  assert.deepEqual(deliveryDifferences('报名邀请共21个字符，1行。', [target()]), []);
  for (const report of [
    '邀请控制在20字以内。',
    '正文约20字。',
    '邀请字数上限20字。',
    '邀请超过20字。',
    '邀请第2行有标点。',
    '邀请20字左右。',
    '邀请要求20-30字。',
    '正文不计标点共20字。',
    '邀请已完成20项核对。',
    '计划提交20字。',
    '文件标题20字。',
  ])
    assert.deepEqual(deliveryDifferences(report, [target()]), [], report);
  const paper = {
    taskId: 'paper',
    title: '论文卡',
    file: { ...v1, version: 'paper-v1', path: '论文卡.md', characters: 670 },
  };
  assert.deepEqual(deliveryDifferences('文件共20字。', [target(), paper]), []);
  assert.equal(
    deliveryDifferences('论文卡670字符；报名邀请20字。', [paper, target()])[0]?.taskId,
    'invitation',
  );
  assert.deepEqual(deliveryDifferences('邀请20字', [target({ ...v1, snapshotAvailable: false })]), []);
});

test('review checks only the current chain, rejects a conflicting verdict once, then accepts the corrected summary', async (t) => {
  const row = task({ files: [{ ...v1, characters: 20 }, v2] });
  const f = fixture(t, row, 'run1', [
    written(v1, initial),
    written(v2, revised),
    {
      id: 'worker-report',
      role: 'assistant',
      text: '报名邀请共20字。',
      at: 25,
    },
  ]);
  const first = (await f.inspect()) as Awaited<ReturnType<typeof f.inspect>> & {
    deliveryFiles: Task['files'];
    workerDifferences: unknown[];
  };
  assert.deepEqual(
    first.deliveryFiles.map((file) => [file.version, file.characters]),
    [['v1', 21]],
  );
  assert.equal(first.workerDifferences.length, 1);
  const bad = (await f.review('报名邀请20字。')) as {
    status: string;
    recheck: { state: string; differences: unknown[] };
  };
  assert.equal(bad.status, 'review');
  assert.equal(bad.recheck.state, 'required');
  assert.equal(bad.recheck.differences.length, 1);
  await assert.rejects(f.review('报名邀请20字。'), /task_inspect/);
  await f.inspect();
  const done = (await f.review('报名邀请21字，1行。')) as { status: string; deliveryFiles: Task['files'] };
  assert.equal(done.status, 'done');
  assert.equal(done.deliveryFiles[0]?.version, 'v1');
  assert.equal(f.manager.list()[0]?.files.find((file) => file.version === 'v1')?.characters, 21);
});

test('an unresolved numeric conflict terminates the same review instead of looping or silently accepting', async (t) => {
  const f = fixture(t, task(), 'run1', [written(v1, initial)]);
  await f.inspect();
  await f.review('邀请20字。');
  await f.inspect();
  const bad = (await f.review('邀请20字。')) as { status: string; recheck: { state: string } };
  assert.equal(bad.status, 'failed');
  assert.equal(bad.recheck.state, 'unresolved');
  assert.equal(f.manager.list()[0]?.status, 'failed');
  await assert.rejects(f.review('邀请21字。'), /task_inspect/);
});

test('read-only revisions use the original snapshot, with a separate exact preview of a newer version', async (t) => {
  const row = task({
    runs: [
      { id: 'revision', revisionOf: 'run1', status: 'review', summary: '', at: 12, sessionId: 'worker' },
      ...task().runs,
    ],
  });
  const f = fixture(t, row, 'revision', [written(v1, initial), written(v2, revised)]);
  const inspected = (await f.inspect('v2')) as unknown as {
    fileVersion: Task['files'][number] | undefined;
    deliveryFiles: Task['files'];
    file: string | undefined;
  };
  assert.ok(inspected.fileVersion);
  assert.equal(inspected.deliveryFiles[0]?.version, 'v1');
  assert.equal(inspected.fileVersion.version, 'v2');
  assert.equal(inspected.fileVersion.characters, 10);
  assert.equal(inspected.file, revised);
  assert.equal(((await f.review('邀请21字。')) as { status: string }).status, 'done');
});

test('historical report cards flag the old mismatch and keep the ten-character revision independent', () => {
  const row = task();
  const receipt = (runId: string, id: string, at: number): Message => ({
    role: 'tool',
    tool: 'task_review',
    id,
    at,
    text: JSON.stringify({ taskId: row.id, sessionId: row.sessionId, runId, status: 'done' }),
  });
  const old: Message = { role: 'assistant', id: 'old', at: 12, text: '报名邀请：20字。' };
  const fresh: Message = { role: 'assistant', id: 'new', at: 22, text: '报名邀请：10字。' };
  const reports = reportCards([receipt('run1', 'r1', 11), old, receipt('run2', 'r2', 21), fresh], [row]);
  assert.equal(reports.get(old.id)?.[0].files[0]?.version, 'v1');
  assert.equal(reports.get(old.id)?.[0].differences?.[0]?.actual, 21);
  assert.equal(reports.get(fresh.id)?.[0].files[0]?.version, 'v2');
  assert.deepEqual(reports.get(fresh.id)?.[0].differences, []);
  assert.equal(old.text, '报名邀请：20字。');
});

test('webpage metrics and quoted figures are distinct from the reported file length', async (t) => {
  const paper = {
    taskId: 'paper',
    title: '论文速读',
    file: { ...v1, path: 'paper.md', lines: 41, characters: 1757 },
  };
  for (const report of [
    '用 fetch_url 读取摘要页（5706 字符，未截断），核对后写入 paper.md。',
    '论文速读引用的摘要页 5706 字符，实际 paper.md 共 41 行，1757 字符。',
    'paper.md 已核对，来源页面字符数为 5706，文件长度为1757字符。',
    '论文速读结果中提到的 5706 字符指网页，交付文件共 1757 字符。',
  ])
    assert.deepEqual(deliveryDifferences(report, [paper]), [], report);
  const conflict = deliveryDifferences('摘要页（5706字符），paper.md 共 41 行，1800 字符。', [paper]);
  assert.deepEqual(
    conflict.map((d) => [d.metric, d.reported, d.actual]),
    [['characters', 1800, 1757]],
  );
  const f = fixture(t, task(), 'run1', [written(v1, initial)]);
  await f.inspect();
  const reviewed = await f.review('邀请文案核对了原网页（5706 字符），交付文件共 21 字。');
  assert.ok('status' in reviewed && reviewed.status === 'done');
});

test('distinguish source row locations and table records from complete file length', () => {
  const target = { taskId: 'weekly', title: '项目周报', file: { ...v1, path: 'weekly.md', lines: 19 } };
  for (const report of [
    'weekly.md 的原始第 4 行是复核，完成数为 2。',
    'weekly.md 统计原始第 2、3、4 行，未完成项为第 4 行。',
    '项目周报按第 2, 3, 4 行计算。',
    '项目周报记录第 2 至 4 行，源数据 4 行。',
    '项目周报的表格共 4 行，文件共 19 行。',
    'weekly.md 含 4 行原始资料。文件共 19 行。',
    'weekly.md 校验码 09abc4b1，未完成项原始行号 4，复核。',
    '本次交付的 weekly.md 文件行数为 19，原始第4行待办。',
  ])
    assert.deepEqual(deliveryDifferences(report, [target]), [], report);
  for (const report of ['weekly.md 共 4 行。', '项目周报：文件共 4 行。', '文件行数为 4。']) {
    assert.deepEqual(
      deliveryDifferences(report, [target]).map((d) => [d.metric, d.actual, d.reported]),
      [['lines', 19, 4]],
      report,
    );
  }
});
