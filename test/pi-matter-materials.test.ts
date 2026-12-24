import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatterRecord, Task } from '../src/pi/shared';
import {
  clearMaterialStars,
  filterMaterials,
  groupMaterials,
  loadMaterialStars,
  materialCategory,
  materialStarsKey,
  materialTypes,
  matterMaterialRows,
  saveMaterialStars,
} from '../src/pi/renderer/matter-materials';

const now = new Date(2026, 11, 23, 12);
const today = +new Date(2026, 11, 23, 9);
const week = +new Date(2026, 11, 22, 9);
const month = +new Date(2026, 11, 3, 9);
const older = +new Date(2026, 10, 3, 9);
const record: MatterRecord = {
  id: 'one',
  title: '事项',
  goal: '',
  projects: [],
  created: older,
  updated: today,
  references: [
    { name: 'summary.md', bytes: 20, at: week },
    { name: 'input.txt', bytes: 10 },
  ],
};
function task(id: string, files: Task['files']): Task {
  return {
    id,
    matterId: record.id,
    delegationId: id,
    sessionId: 'session-' + id,
    workspace: '',
    topic: '事项',
    title: id === 'A' ? '任务 ALPHA' : '任务 BETA',
    goal: '',
    status: 'done',
    summary: '',
    created: older,
    updated: today,
    takeover: false,
    pending: [],
    files,
    runs: [],
  };
}
const tasks = [
  task('A', [
    { sessionId: 'a', path: 'nested/summary.md', at: older, version: 'v1' },
    { sessionId: 'a', path: 'nested/summary.md', at: today, version: 'v2' },
    { sessionId: 'a', path: 'data.csv', at: month },
  ]),
  task('B', [{ sessionId: 'b', path: 'nested/summary.md', at: week, version: 'v2' }]),
];

test('latest files and reference rows have distinct stable identities; all files adds historical records', () => {
  const latest = matterMaterialRows(record, tasks, false);
  const all = matterMaterialRows(record, tasks, true);
  assert.equal(latest.length, 5);
  assert.equal(all.length, 6);
  assert.equal(new Set(all.map((row) => row.key)).size, 6);
  assert.deepEqual(materialTypes(latest), ['CSV', 'MD', 'TXT']);
  assert.deepEqual(
    groupMaterials(latest, 'task').map((g) => [g.label, g.rows.length]),
    [
      ['任务 ALPHA', 2],
      ['任务 BETA', 1],
      ['参考资料', 2],
    ],
  );
  assert.deepEqual(
    groupMaterials(all, 'time', now).map((g) => [g.label, g.rows.length]),
    [
      ['今天', 1],
      ['本周', 2],
      ['本月', 1],
      ['2026年11月', 1],
      ['时间未记录', 1],
    ],
  );
  assert.equal(all.filter((r) => r.name === 'summary.md').length, 4);
  assert.ok(latest.every((row) => all.some((candidate) => row.key === candidate.key)));
  assert.ok(
    matterMaterialRows({ ...record, id: 'two' }, tasks, true).every(
      (row) => !all.some((r) => r.key === row.key),
    ),
  );
});

test('filtering combines filename, task, actual type and exact stars', () => {
  const all = matterMaterialRows(record, tasks, true);
  const first = all.find(
    (r) => r.kind === 'delivery' && r.task.id === 'A' && r.latest && r.name === 'summary.md',
  )!;
  assert.equal(filterMaterials(all, 'summary', 'MD', false, new Set()).length, 4);
  assert.equal(filterMaterials(all, 'ALPHA summary', 'MD', false, new Set()).length, 2);
  assert.deepEqual(filterMaterials(all, 'summary', 'MD', true, new Set([first.key])), [first]);
  assert.equal(filterMaterials(all, 'summary', 'CSV', false, new Set()).length, 0);
});

test('material categories classify document, sheet, slide, image, code, media and other by suffix', () => {
  const cases: [string, ReturnType<typeof materialCategory>][] = [
    ['readme.md', 'document'],
    ['NOTES.TXT', 'document'],
    ['report.pdf', 'document'],
    ['draft.v2.MD', 'document'],
    ['folder/REPORT.PdF', 'document'],
    ['data.csv', 'sheet'],
    ['BOOK.XLSX', 'sheet'],
    ['ledger.xls', 'sheet'],
    ['deck.pptx', 'slide'],
    ['SLIDES.PPT', 'slide'],
    ['photo.png', 'image'],
    ['PIC.JPG', 'image'],
    ['diagram.svg', 'image'],
    ['main.ts', 'code'],
    ['SCRIPT.PY', 'code'],
    ['app.js', 'code'],
    ['STYLE.CSS', 'code'],
    ['clip.mp4', 'media'],
    ['SONG.MP3', 'media'],
    ['archive.zip', 'other'],
    ['LICENSE', 'other'],
    ['README', 'other'],
  ];
  for (const [name, category] of cases) assert.equal(materialCategory(name), category, name);
});

test('local storage persists same assistant and discards reset or invalid star keys', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const [row] = matterMaterialRows(record, tasks, false);
  saveMaterialStars(storage, 'old', new Set([row.key]));
  assert.deepEqual(loadMaterialStars(storage, 'old'), new Set([row.key]));
  assert.deepEqual(loadMaterialStars(storage, 'new'), new Set());
  assert.ok(!values.has(materialStarsKey));
  values.set(materialStarsKey, '{invalid');
  assert.deepEqual(loadMaterialStars(storage, 'old'), new Set());
  assert.ok(!values.has(materialStarsKey));
  saveMaterialStars(storage, 'old', new Set([row.key]));
  clearMaterialStars(storage);
  assert.equal(values.size, 0);
});
