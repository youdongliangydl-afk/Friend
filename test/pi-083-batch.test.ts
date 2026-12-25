import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createPiTools } from '../src/pi/tools';

type BatchItem =
  | { path: string; content: string; sha256: string; size: number; ok: true }
  | { path: string; ok: false; error: string };

interface BatchResult {
  items: BatchItem[];
  succeeded: number;
  failed: number;
}

type ToolResult = {
  content: { type: string; text?: string }[];
  details: Record<string, unknown>;
  isError: boolean;
};

type CallableTool = {
  execute: (id: string, input: unknown, signal: AbortSignal) => Promise<ToolResult>;
};

function workspace(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-read-batch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function batchTool(options: { workspace: string }): CallableTool {
  const tools = createPiTools({ ...options, standardBatch: true });
  const tool = tools.find((item) => item.name === 'read_batch');
  assert.ok(tool, 'read_batch must be registered when standardBatch is enabled');
  return tool as unknown as CallableTool;
}

async function call(options: { workspace: string }, input: unknown, signal?: AbortSignal) {
  const result = await batchTool(options).execute(
    'call_read_batch',
    input,
    signal ?? new AbortController().signal,
  );
  const text = result.content.find((item) => item.type === 'text')?.text ?? '';
  let message: BatchResult | undefined;
  try {
    message = JSON.parse(text) as BatchResult;
  } catch {
    message = undefined;
  }
  return { result, text, message };
}

function success(item: BatchItem) {
  assert.equal(item.ok, true);
  return item as Extract<BatchItem, { ok: true }>;
}

function failure(item: BatchItem) {
  assert.equal(item.ok, false);
  return item as Extract<BatchItem, { ok: false }>;
}

test('read_batch returns ordered mixed JSON, deduping exact paths and sanitizing failures', async (t) => {
  const root = workspace(t);
  const options = { workspace: root };
  mkdirSync(join(root, 'folder'));
  writeFileSync(join(root, 'a.txt'), 'alpha\n');
  writeFileSync(join(root, 'b.json'), '{"n":2}');
  writeFileSync(join(root, 'folder', 'c.md'), '中文');
  writeFileSync(join(root, 'binary.bin'), new Uint8Array([0xff, 0xfe, 0x00]));

  const { result, text, message } = await call(options, {
    paths: [
      'b.json',
      'a.txt',
      'b.json',
      'missing.txt',
      'folder',
      'binary.bin',
      'folder/c.md',
      'a.txt',
    ],
  });
  assert.equal(result.isError, false);
  assert.equal(result.details.status, 'ok');
  assert.ok(message);
  assert.equal(message.items.length, 6);
  assert.equal(message.succeeded, 3);
  assert.equal(message.failed, 3);
  assert.deepEqual(
    message.items.map((item) => item.path),
    ['b.json', 'a.txt', 'missing.txt', 'folder', 'binary.bin', 'folder/c.md'],
  );
  assert.deepEqual(success(message.items[0]), {
    path: 'b.json',
    content: '{"n":2}',
    sha256: sha256('{"n":2}'),
    size: 7,
    ok: true,
  });
  assert.deepEqual(success(message.items[1]), {
    path: 'a.txt',
    content: 'alpha\n',
    sha256: sha256('alpha\n'),
    size: 6,
    ok: true,
  });
  assert.deepEqual(success(message.items[5]), {
    path: 'folder/c.md',
    content: '中文',
    sha256: sha256('中文'),
    size: 6,
    ok: true,
  });
  for (const index of [2, 3, 4]) {
    const item = failure(message.items[index]);
    assert.ok(item.error.length > 0);
    assert.equal(item.error.includes(root), false);
  }
  assert.equal(text.includes(root), false);
  assert.doesNotMatch(text, /ENOENT|lstat|EACCES|EPERM/);
});

test('numeric extrema retain their files and ties, and partial batches do not invent totals', async (t) => {
  const root = workspace(t);
  const paths = ['a.json', 'b.json', 'c.json'];
  for (const [i, amount] of [11, 21, 21].entries())
    writeFileSync(join(root, paths[i]), JSON.stringify({ amount, ref: `id-${i}`, ratio: i + 0.5 }));
  const read = async (names: string[]) => JSON.parse((await call({ workspace: root }, { paths: names })).text);
  const { numericColumns } = await read(paths);
  assert.deepEqual(numericColumns[0], {
    field: 'amount', min: 11, minFiles: ['a.json'], max: 21, maxFiles: ['b.json', 'c.json'], sum: 53,
  });
  assert.equal(numericColumns[1].sum, undefined);
  assert.equal((await read([...paths, 'absent.json'])).numericColumns, undefined);
});

test('read_batch reports an explicit failure when every path fails', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'binary.bin'), new Uint8Array([0xff, 0xfe]));
  const { result, text, message } = await call(
    { workspace: root },
    { paths: ['missing.txt', 'binary.bin'] },
  );
  assert.equal(result.isError, true);
  assert.equal(result.details.status, 'error');
  assert.ok(message);
  assert.equal(message.items.length, 2);
  assert.equal(message.succeeded, 0);
  assert.equal(message.failed, 2);
  assert.ok(message.items.every((item) => !item.ok));
  assert.equal(text.includes(root), false);
  assert.doesNotMatch(text, /ENOENT|lstat/);
});

test('read_batch rejects escaping, absolute, .git and invalid paths without echoing them', async (t) => {
  const root = workspace(t);
  const outside = workspace(t);
  writeFileSync(join(root, 'a.txt'), 'ok');
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  const absolute = join(outside, 'secret.txt');
  const unsafe = ['../outside-secret.txt', absolute, 'a/../a.txt', '.git/config'];
  const { result, text, message } = await call(
    { workspace: root },
    { paths: ['a.txt', ...unsafe, '../outside-secret.txt'] },
  );
  assert.equal(result.isError, false);
  assert.ok(message);
  assert.equal(message.items.length, 5);
  assert.equal(message.succeeded, 1);
  assert.equal(message.failed, 4);
  assert.equal(success(message.items[0]).content, 'ok');
  for (const item of message.items.slice(1)) {
    const failed = failure(item);
    assert.equal(failed.path.includes('..'), false);
    assert.equal(failed.path.startsWith('/'), false);
    assert.equal(failed.path.includes(root), false);
    assert.equal(failed.path.includes('secret'), false);
    assert.ok(failed.error.length > 0);
    assert.equal(failed.error.includes(root), false);
    assert.equal(failed.error.includes('secret'), false);
  }
  assert.equal(text.includes(outside), false);
  assert.equal(text.includes('secret'), false);
  assert.doesNotMatch(text, /ENOENT|lstat/);
});

test('read_batch enforces the 1 to 24 paths schema', async (t) => {
  const options = { workspace: workspace(t) };
  for (const paths of [[], Array.from({ length: 25 }, (_, index) => `f${index}.txt`)]) {
    const { result, message } = await call(options, { paths });
    assert.equal(result.isError, true);
    assert.equal(result.details.status, 'error');
    assert.equal(message, undefined);
  }
});

test('read_batch rejects symlinks and never exposes their targets', async (t) => {
  const root = workspace(t);
  const outside = workspace(t);
  writeFileSync(join(root, 'inside.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'top-secret');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(join(root, 'inside.txt'), join(root, 'inner-link.txt'));
  mkdirSync(join(root, 'real'));
  writeFileSync(join(root, 'real', 'x.txt'), 'x');
  symlinkSync(join(root, 'real'), join(root, 'linkdir'));

  const { result, text, message } = await call(
    { workspace: root },
    { paths: ['link.txt', 'inner-link.txt', 'linkdir/x.txt', 'inside.txt'] },
  );
  assert.equal(result.isError, false);
  assert.ok(message);
  assert.equal(message.succeeded, 1);
  assert.equal(message.failed, 3);
  assert.equal(success(message.items[3]).content, 'inside');
  for (const item of message.items.slice(0, 3)) {
    const failed = failure(item);
    assert.match(failed.error, /符号链接/);
    assert.equal(failed.error.includes('secret'), false);
  }
  assert.equal(text.includes(outside), false);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('top-secret'), false);
});

test('read_batch enforces per-file and cumulative limits without truncating or dropping items', async (t) => {
  const root = workspace(t);
  const options = { workspace: root };
  writeFileSync(join(root, 'over.txt'), 'x'.repeat(32_001));
  writeFileSync(join(root, 'a.txt'), 'a'.repeat(21_000));
  writeFileSync(join(root, 'b.txt'), 'b'.repeat(21_000));
  writeFileSync(join(root, 'c.txt'), 'c'.repeat(21_000));
  writeFileSync(join(root, 'd.txt'), 'd'.repeat(1_000));
  writeFileSync(join(root, 'e.txt'), 'e');

  const { result, message } = await call(options, {
    paths: ['over.txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'],
  });
  assert.equal(result.isError, false);
  assert.ok(message);
  assert.equal(message.items.length, 6);
  assert.equal(message.succeeded, 4);
  assert.equal(message.failed, 2);
  const over = failure(message.items[0]);
  assert.equal(over.path, 'over.txt');
  assert.match(over.error, /32000/);
  assert.match(over.error, /read/);
  assert.equal(success(message.items[1]).content.length, 21_000);
  assert.equal(success(message.items[2]).content.length, 21_000);
  assert.equal(success(message.items[3]).content.length, 21_000);
  assert.equal(success(message.items[4]).content.length, 1_000);
  const total = failure(message.items[5]);
  assert.equal(total.path, 'e.txt');
  assert.match(total.error, /64000/);
  assert.match(total.error, /read/);
  assert.equal(
    message.items.reduce((sum, item) => sum + (item.ok ? item.content.length : 0), 0),
    64_000,
  );
});

test('read_batch keeps JSON within 100000 characters and marks overflow items for read', async (t) => {
  const root = workspace(t);
  const content = '\n'.repeat(30_000);
  writeFileSync(join(root, 'first.txt'), content);
  writeFileSync(join(root, 'second.txt'), content);

  const { result, text, message } = await call(
    { workspace: root },
    { paths: ['first.txt', 'second.txt'] },
  );
  assert.equal(result.isError, false);
  assert.ok(text.length <= 100_000, `JSON length ${text.length}`);
  assert.ok(message);
  assert.equal(message.items.length, 2);
  assert.equal(message.succeeded, 1);
  assert.equal(message.failed, 1);
  assert.equal(success(message.items[0]).content, content);
  const second = failure(message.items[1]);
  assert.equal(second.path, 'second.txt');
  assert.match(second.error, /100000/);
  assert.match(second.error, /read/);
});

test('read_batch cancels strictly before and during batch reads', async (t) => {
  const root = workspace(t);
  const options = { workspace: root };
  writeFileSync(join(root, 'a.txt'), 'a');
  writeFileSync(join(root, 'b.txt'), 'b');

  const aborted = new AbortController();
  aborted.abort();
  const before = await call(options, { paths: ['a.txt'] }, aborted.signal);
  assert.equal(before.result.isError, true);
  assert.equal(before.result.details.status, 'cancelled');

  const { WorkspaceFiles } = await import('../src/tools/files');
  const original = WorkspaceFiles.prototype.readText;
  const controller = new AbortController();
  let reads = 0;
  WorkspaceFiles.prototype.readText = function (this: InstanceType<typeof WorkspaceFiles>, filePath: string, limit?: number) {
    const snapshot = original.call(this, filePath, limit);
    reads++;
    if (reads === 1) controller.abort();
    return snapshot;
  };
  try {
    const during = await call(options, { paths: ['a.txt', 'b.txt'] }, controller.signal);
    assert.equal(during.result.isError, true);
    assert.equal(during.result.details.status, 'cancelled');
    assert.equal(during.text.includes('"items"'), false);
  } finally {
    WorkspaceFiles.prototype.readText = original;
  }
});
