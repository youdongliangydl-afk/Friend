import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deliveryDifferences,
  deliverySnapshot,
  deliverySources,
  runDeliveryFiles,
  type DeliveryFile,
} from '../src/pi/delivery';
import type { Message, Task } from '../src/pi/shared';

const url = 'https://arxiv.org/abs/2510.22344v1';
const otherUrl = 'https://arxiv.org/abs/2510.22344v2';

const fetchReceipt = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  role: 'tool',
  tool: 'fetch_url',
  at: 1,
  text: '原始页面',
  httpStatus: 200,
  sources: [{ title: '论文', url }],
  ...overrides,
});

const makeFile = (version: string, overrides: Partial<DeliveryFile> = {}): DeliveryFile => ({
  path: 'draft.md',
  version,
  at: 10,
  sessionId: 's',
  snapshotAvailable: true,
  ...overrides,
});

const writeReceipt = (file: DeliveryFile, after: string, overrides: Partial<Message> = {}): Message => ({
  id: file.version!,
  role: 'tool',
  at: file.at,
  text: 'applied',
  applied: true,
  file: file.path,
  after,
  ...overrides,
});

test('links embedded in larger URLs or paths are not attributed as citations', () => {
  const v1 = makeFile('v1');
  const embedded = [
    `https://mirror.example/#${url}`,
    `https://mirror.example/@${url}`,
    `https://mirror.example/?to=${url}`,
    `https://mirror.example/${url}`,
    `https://mirror.example/_${url}`,
    `https://mirror.example/-${url}`,
    `https://mirror.example/.${url}`,
    `https://mirror.example/%${url}`,
    `https://mirror.example/~${url}`,
    `https://mirror.example/+${url}`,
    `https://mirror.example/:${url}`,
    `https://mirror.example/;${url}`,
    `https://mirror.example/,${url}`,
    `cache:${url}`,
    `${url}0`,
    `${url}.html`,
    `${url}/extra`,
    `${url}#section`,
    `${url}?view=1`,
    `${url}-copy`,
    `${url})/evil`,
    `${url})evil`,
    `${url}.evil`,
    `${url}]evil`,
    `https://mirror.example/redirect?u=${encodeURIComponent(url)}`,
  ];
  for (const body of embedded) {
    assert.deepEqual(
      deliverySources([fetchReceipt('f'), writeReceipt(v1, body)], [v1])[0]?.citedBy,
      [],
      body,
    );
  }
});

test('complete URL tokens in prose and markdown remain citations', () => {
  const v1 = makeFile('v1');
  const valid = [
    url,
    `[来源](${url})`,
    `<${url}>`,
    `来源 ${url}。`,
    `（${url}）`,
    `"${url}"`,
    `'${url}'`,
    `[${url}]`,
    `(见 ${url})。`,
    `(见 ${url}).`,
    `(见 ${url}), 完成`,
    `链接：${url}`,
    `来源：${url}；完成`,
  ];
  for (const body of valid) {
    assert.deepEqual(
      deliverySources([fetchReceipt('f'), writeReceipt(v1, body)], [v1])[0]?.citedBy,
      ['v1'],
      body,
    );
  }
});

test('re-fetched pages keep the latest receipt and citations stay per file version', () => {
  const v1 = makeFile('v1', { at: 10 });
  const v2 = makeFile('v2', { at: 20 });
  const v3 = makeFile('v3', { at: 30, path: 'notes.md' });
  const pages = deliverySources(
    [
      fetchReceipt('f1', { at: 1 }),
      fetchReceipt('f2', { at: 2, sources: [{ title: '修订页', url }] }),
      fetchReceipt('f3', { at: 3, sources: [{ title: '第二篇', url: otherUrl }] }),
      fetchReceipt('f4', {
        at: 4,
        httpStatus: 503,
        sources: [{ title: '失效', url: 'https://failed.example/' }],
      }),
      writeReceipt(v1, `[来源](${url})`),
      writeReceipt(v2, otherUrl),
      writeReceipt(v3, `引用 ${url}。`),
    ],
    [v1, v2, v3],
  );
  assert.deepEqual(pages, [
    { version: 'f2', title: '修订页', url, citedBy: ['v1', 'v3'] },
    { version: 'f3', title: '第二篇', url: otherUrl, citedBy: ['v2'] },
  ]);
});

test('citations and snapshots ignore superseded, unapplied and prior-workspace receipts', () => {
  const v1 = makeFile('v1');
  const v2 = makeFile('v2', { at: 20 });
  assert.deepEqual(
    deliverySources(
      [fetchReceipt('f'), writeReceipt(v1, `[来源](${url})`), writeReceipt(v2, '已删除引用')],
      [v2],
    )[0]?.citedBy,
    [],
  );
  for (const overrides of [
    { priorWorkspace: true },
    { error: true },
    { running: true },
    { applied: false },
  ]) {
    assert.deepEqual(
      deliverySources([fetchReceipt('f'), writeReceipt(v1, `[来源](${url})`, overrides)], [v1])[0]?.citedBy,
      [],
      JSON.stringify(overrides),
    );
  }
  const stale = deliverySnapshot(v1, [writeReceipt(v1, '正文', { priorWorkspace: true })]);
  assert.equal(stale.snapshotAvailable, false);
  assert.equal(stale.characters, undefined);
  assert.equal(deliverySnapshot(v1, [writeReceipt(v1, '正文')]).characters, 2);
});

test('delivery files follow the current revision chain only', () => {
  const task: Pick<Task, 'sessionId' | 'files' | 'runs'> = {
    sessionId: 's',
    files: [
      makeFile('v4', { runId: 'r3', at: 40 }),
      makeFile('v3', { runId: 'r9', at: 30 }),
      makeFile('v2', { runId: 'r2', at: 20 }),
      makeFile('v1', { runId: 'r1', at: 10 }),
    ],
    runs: [
      { id: 'r3', revisionOf: 'r2', at: 40, sessionId: 's', status: 'review', summary: '' },
      { id: 'r2', revisionOf: 'r1', at: 20, sessionId: 's', status: 'done', summary: '' },
      { id: 'r1', at: 10, sessionId: 's', status: 'done', summary: '' },
      { id: 'r9', at: 30, sessionId: 's', status: 'done', summary: '' },
    ],
  };
  assert.deepEqual(
    runDeliveryFiles(task, 'r3', 35).map((file) => file.version),
    ['v2'],
  );
  assert.deepEqual(
    runDeliveryFiles(task, 'r3', 45).map((file) => file.version),
    ['v4'],
  );
  assert.deepEqual(
    runDeliveryFiles(task, 'r9').map((file) => file.version),
    ['v3'],
  );
});

test('source-file measurements are not attributed to the delivered file', () => {
  const delivered = {
    taskId: 'report',
    title: '项目报告',
    file: makeFile('paper-v1', { path: 'report.md', characters: 1757, lines: 41 }),
  };
  for (const report of [
    '来源文件共 5706 字符。',
    '输入文件行数为 12。',
    '参考文档共 300 字。',
    '原始文件共 8 行。',
    '来源页面字符数为 5706。',
    'report.md 来源文件共 5706 字符。',
  ]) {
    assert.deepEqual(deliveryDifferences(report, [delivered]), [], report);
  }
  for (const report of ['文件共 1800 字符。', '交付文件共 1800 字符。', 'report.md 共 1800 字符。']) {
    assert.deepEqual(
      deliveryDifferences(report, [delivered]).map((d) => [d.metric, d.actual, d.reported]),
      [['characters', 1757, 1800]],
      report,
    );
  }
});
