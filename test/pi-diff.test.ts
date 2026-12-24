import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from '../src/pi/shared';
import {
  changeTree,
  changeTurns,
  compareSnapshot,
  diffHunkStarts,
  diffRows,
} from '../src/pi/renderer/workbench-diff-model';

const user = (id: string): Message => ({ id, role: 'user', text: id, at: 0 });
const write = (
  id: string,
  before: string | undefined,
  after: string | undefined,
  applied = true,
): Message => ({ id, role: 'tool', text: '', at: 0, before, after, file: 'src/main.ts', applied });
function compared(before: string, after: string) {
  const result = compareSnapshot(write('write', before, after));
  assert.ok('parts' in result);
  return result;
}

test('transcript turns use user boundaries and separate unapplied proposals', () => {
  const changes = changeTurns([
    user('first'),
    write('write', '', 'hello'),
    user('second'),
    write('edit', 'hello', 'world'),
    write('proposal', 'world', 'rejected', false),
    user('third'),
  ]);
  assert.deepEqual(
    changes.map((turn) => [turn.id, turn.changes.map((m) => m.id), turn.proposals.map((m) => m.id)]),
    [
      ['third', [], []],
      ['second', ['edit'], ['proposal']],
      ['first', ['write'], []],
    ],
  );
});

test('actual snapshots produce line counts, paired line numbers, intraline spans and context gaps', (t) => {
  // Freeze the 2 ms intraline budget while checking the exact edit, even on a busy CI host.
  t.mock.method(Date, 'now', () => 1000);
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\nconst score = 10;\nend\n';
  const after = 'one\ntwo\nthree\nfour\nfive\nsix\nconst score = 20;\nadded\nend\n';
  const diff = compared(before, after);
  assert.equal(diff.plus, 2);
  assert.equal(diff.minus, 1);
  const rows = diffRows(diff);
  assert.ok(rows.some((row) => row.kind === 'gap' && row.count === 2));
  const pair = rows.find((row) => row.kind === 'change' && row.before && row.after);
  assert.ok(pair?.kind === 'change');
  assert.equal(pair.before?.number, 7);
  assert.equal(pair.after?.number, 7);
  assert.deepEqual(
    pair.before?.spans?.filter((span) => span.changed).map((span) => span.text),
    ['1'],
  );
  assert.deepEqual(
    pair.after?.spans?.filter((span) => span.changed).map((span) => span.text),
    ['2'],
  );
  const end = rows.at(-1);
  assert.ok(end?.kind === 'context');
  assert.equal(end.before?.number, 8);
  assert.equal(end.after?.number, 9);
});

test('exhausting the intraline budget preserves the text and line numbers', (t) => {
  const diff = compared('const score = 10;\n', 'const score = 20;\n');
  let clock = 0;
  t.mock.method(Date, 'now', () => (clock += 10));
  const [row] = diffRows(diff);
  assert.ok(row?.kind === 'change');
  assert.equal(row.before?.text, 'const score = 10;');
  assert.equal(row.after?.text, 'const score = 20;');
  assert.equal(row.before?.number, 1);
  assert.equal(row.after?.number, 1);
  assert.equal(row.before?.spans, undefined);
  assert.equal(row.after?.spans, undefined);
});

test('empty files and EOF newline differences preserve evidence', () => {
  const empty = compared('', '');
  assert.deepEqual([empty.plus, empty.minus], [0, 0]);
  const created = compareSnapshot({ ...write('new', undefined, 'a\n'), beforeHash: null });
  assert.ok('parts' in created);
  assert.deepEqual([created.plus, created.minus], [1, 0]);
  const changed = compared('a', 'a\n');
  assert.deepEqual([changed.plus, changed.minus], [1, 1]);
  const row = diffRows(changed)[0];
  assert.ok(row.kind === 'change');
  assert.equal(row.before?.newline, false);
  assert.equal(row.after?.newline, true);
});

test('missing snapshots and oversized comparisons expose unknown counts', () => {
  assert.ok('reason' in compareSnapshot(write('missing-before', undefined, 'a')));
  assert.ok('reason' in compareSnapshot(write('missing-after', 'a', undefined)));
  assert.ok('reason' in compareSnapshot(write('oversized', 'x'.repeat(400_000), 'y')));
  const many = compared('', 'added\n'.repeat(300));
  assert.equal(many.plus, 300);
  const rows = diffRows(many);
  assert.equal(rows.length, 201);
  assert.equal(rows.at(-1)?.kind, 'limit');
});

test('tree deduplicates snapshot paths without conflating identical basenames or historical folder/file names', () => {
  const nodes = changeTree(['src/app.ts', 'test/app.ts', 'src/app.ts', 'src']);
  assert.deepEqual(
    nodes.map((n) => n.path),
    ['src/', 'test/', 'src'],
  );
  assert.equal(nodes[0].children[0].path, 'src/app.ts');
  assert.equal(nodes[1].children[0].path, 'test/app.ts');
  assert.equal(nodes[2].file, true);
});

test('navigation anchors each contiguous rendered hunk once and skips context or truncated rows', () => {
  const rows = diffRows(compared('a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nB\nc\nd\ne\nf\nG\nh\n'));
  const starts = diffHunkStarts(rows);
  assert.equal(starts.length, 2);
  assert.deepEqual(
    starts.map((index) => {
      const row = rows[index];
      return row.kind === 'change' && row.after?.number;
    }),
    [2, 7],
  );
  assert.deepEqual(diffHunkStarts(diffRows(compared('', 'new\n'.repeat(300)))), [0]);
  assert.deepEqual(diffHunkStarts(diffRows(compared('same\n', 'same\n'))), []);
});
