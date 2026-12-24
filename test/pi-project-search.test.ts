import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { searchProject } from '../src/pi/project-search';
import { WorkspaceFiles } from '../src/tools/files';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-project-search-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, content: string | Buffer) => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  return { root, write };
}

test('project search returns every literal occurrence with original spelling, UTF-16 positions and the file hash', async (t) => {
  const { root, write } = fixture(t);
  const path = join('src', '例子.txt');
  write(path, '😀C++ c++\r\n地图地图\rK K\nΣ σ ς\n.* .x');
  const { hash } = new WorkspaceFiles(root).readText(path);
  const result = await searchProject(root, 'c++');
  assert.deepEqual(result, {
    matches: [
      { path, line: 1, column: 3, text: '😀C++ c++', start: 2, length: 3, hash },
      { path, line: 1, column: 7, text: '😀C++ c++', start: 6, length: 3, hash },
    ],
    truncated: false,
    skipped: { binary: 0, oversized: 0, unreadable: 0 },
  });
  for (const [query, line, columns] of [
    ['地图', 2, [1, 3]],
    ['k', 3, [1, 3]],
    ['σ', 4, [1, 3, 5]],
    ['.*', 5, [1]],
    ['😀', 1, [1]],
  ] as const) {
    const { matches } = await searchProject(root, query);
    assert.deepEqual(
      matches.map((match) => match.column),
      columns,
    );
    assert.ok(
      matches.every((match) => match.line === line && match.length === query.length && match.hash === hash),
    );
  }
});

test('project search keeps bounded context with a highlight offset and valid Unicode at excerpt boundaries', async (t) => {
  const { root, write } = fixture(t);
  const left = 'x'.repeat(70) + '😀' + 'x'.repeat(59);
  const right = 'y'.repeat(59) + '😀' + 'y'.repeat(70);
  write('long.txt', left + 'Needle' + right);
  const { matches } = await searchProject(root, 'needle');
  assert.equal(matches.length, 1);
  const match = matches[0];
  assert.equal(match.column, left.length + 1);
  assert.equal(match.text.slice(match.start, match.start + match.length), 'Needle');
  assert.ok(match.text.startsWith('…😀') && match.text.endsWith('😀…'));
  assert.ok(match.text.length < 140);
});

test('project search excludes hidden entries, dependency trees, symlinks and unsupported files', async (t) => {
  const { root, write } = fixture(t);
  const outside = fixture(t);
  outside.write('secret.txt', 'needle');
  write('visible.txt', 'needle');
  for (const path of [
    '.secret',
    '.hidden/file.txt',
    '.env.local',
    'node_modules/pkg/index.js',
    'vendor/dep.txt',
    'dist/generated.txt',
  ])
    write(path, 'needle');
  write('binary.txt', Buffer.from([0, 0x61]));
  write('invalid-utf8.txt', Buffer.from([0xff, 0x61]));
  write('oversized.txt', Buffer.alloc(512 * 1024 + 1, 0x61));
  symlinkSync(join(outside.root, 'secret.txt'), join(root, 'linked-file.txt'));
  symlinkSync(outside.root, join(root, 'linked-directory'));
  // WorkspaceFiles forbids multiple hard links because their other paths may be outside the project.
  linkSync(join(outside.root, 'secret.txt'), join(root, 'hardlink.txt'));
  const result = await searchProject(root, 'needle');
  assert.deepEqual(
    result.matches.map((match) => match.path),
    ['visible.txt'],
  );
  assert.deepEqual(result.skipped, { binary: 2, oversized: 1, unreadable: 1 });
  assert.equal(result.truncated, false);
});

test('project search signals result truncation only if a further occurrence is omitted', async (t) => {
  const { root, write } = fixture(t);
  write('many.txt', 'x '.repeat(500));
  const complete = await searchProject(root, 'x');
  assert.equal(complete.matches.length, 500);
  assert.equal(complete.truncated, false);
  write('many.txt', 'x '.repeat(501));
  const limited = await searchProject(root, 'x');
  assert.equal(limited.matches.length, 500);
  assert.equal(limited.truncated, true);
});

test('project search respects the aggregate reading and directory entry budgets', async (t) => {
  const { root, write } = fixture(t);
  // The files are all individually admissible; the complete scope exceeds the total reading budget.
  const large = Buffer.alloc(512 * 1024, 0x61);
  for (let n = 0; n < 33; n++) write(`large/${n}.txt`, large);
  const bytes = await searchProject(root, 'needle');
  assert.equal(bytes.truncated, true);
  assert.equal(bytes.matches.length, 0);
  assert.equal(bytes.skipped.oversized, 0);

  // Ignored entries must still count towards the cost of directory discovery.
  const entries = fixture(t);
  for (let n = 0; n < 3001; n++) entries.write(`.hidden-${n}`, '');
  const limited = await searchProject(entries.root, 'needle');
  assert.equal(limited.truncated, true);
  assert.equal(limited.matches.length, 0);
});

test('project search validates single-line terms and supports cancellation before and during traversal', async (t) => {
  const { root, write } = fixture(t);
  write('visible.txt', 'needle');
  for (const query of ['', '  ', 'a'.repeat(257), 'two\nlines', 'two\rlines', 'nul\0'])
    await assert.rejects(searchProject(root, query), /搜索词/);

  const before = new AbortController();
  before.abort();
  await assert.rejects(searchProject(root, 'needle', before.signal), { name: 'AbortError' });
  const during = new AbortController();
  const pending = searchProject(root, 'needle', during.signal);
  const cancel = setImmediate().then(() => during.abort());
  await assert.rejects(pending, { name: 'AbortError' });
  await cancel;
  assert.equal((await searchProject(root, 'needle')).matches.length, 1);
});
