import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as checkpoint from '../src/pi/ptc-checkpoint';
import { WorkspaceFiles } from '../src/tools/files';

type Item = Awaited<ReturnType<typeof checkpoint.ptcCheckpoint>>['items'][number];

async function withDb<T>(file: string, action: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const db = new DatabaseSync(file);
  try {
    return await action(db);
  } finally {
    db.close();
  }
}

function storedRows(db: DatabaseSync): Record<string, unknown>[] {
  return db
    .prepare('SELECT sid, root, params, path, sha256, result, updated FROM ptc_checkpoints ORDER BY path')
    .all()
    .map((row) => ({ ...row }));
}

function countManyItem(item: Item): Extract<Item, { ok: true; counts: number[] }> {
  if (!item.ok || !('counts' in item)) {
    throw new Error(`预期批量计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

function failedItem(item: Item): Extract<Item, { ok: false }> {
  if (item.ok) throw new Error(`预期失败：${item.path}`);
  return item;
}

function spyReads() {
  const reads: string[] = [];
  const original = WorkspaceFiles.prototype.readText;
  WorkspaceFiles.prototype.readText = function (this: WorkspaceFiles, path: string, limit?: number) {
    reads.push(path);
    return original.call(this, path, limit);
  };
  return {
    reads,
    restore() {
      WorkspaceFiles.prototype.readText = original;
    },
  };
}

function assertSingleReads(reads: string[], expected: string[]): void {
  assert.equal(reads.length, expected.length);
  assert.deepEqual([...reads].sort(), [...expected].sort());
}

test('批量计数沿用原 schema 键并声明受限 count 数组', () => {
  const schema = checkpoint.ptcCheckpointTool.schema as {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, Record<string, unknown>>;
  };
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['paths']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['count', 'fields', 'paths']);
  const count = schema.properties.count as {
    maxLength?: number;
    anyOf?: Array<{
      type?: string;
      minLength?: number;
      maxLength?: number;
      minItems?: number;
      maxItems?: number;
      uniqueItems?: boolean;
      items?: { type?: string; minLength?: number; maxLength?: number };
    }>;
  };
  assert.equal(count.maxLength, 200);
  assert.equal(count.anyOf?.length, 2);
  assert.deepEqual(count.anyOf?.[0], { type: 'string', minLength: 1, maxLength: 200 });
  const arrayBranch = count.anyOf?.[1];
  assert.equal(arrayBranch?.type, 'array');
  assert.equal(arrayBranch?.minItems, 1);
  assert.equal(arrayBranch?.maxItems, 16);
  assert.equal(arrayBranch?.uniqueItems, true);
  assert.deepEqual(arrayBranch?.items, { type: 'string', minLength: 1, maxLength: 200 });
});

test('批量 count 参数全局校验：有限、唯一、非空且与 fields 互斥', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-batch-args-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'ok.txt'), 'foo foo');
    const signal = new AbortController().signal;
    const sparse: unknown[] = [];
    sparse[1] = 'foo';
    const invalid: Record<string, unknown>[] = [
      { paths: ['ok.txt'], count: [] },
      { paths: ['ok.txt'], count: ['foo', 'foo'] },
      { paths: ['ok.txt'], count: ['foo', ''] },
      { paths: ['ok.txt'], count: ['foo', 'x'.repeat(201)] },
      { paths: ['ok.txt'], count: Array.from({ length: 17 }, (_, i) => `t${i}`) },
      { paths: ['ok.txt'], count: ['foo', 1] },
      { paths: ['ok.txt'], count: sparse },
      { paths: ['ok.txt'], count: null },
      { paths: ['ok.txt'], count: ['foo'], fields: ['id'] },
      { paths: ['ok.txt'], count: ['foo'], extra: true },
    ];
    await withDb(dbFile, async (db) => {
      for (const args of invalid) {
        await assert.rejects(
          () => checkpoint.ptcCheckpoint(db, 'session-batch-args', workspace, args, signal),
        );
      }
      const single = await checkpoint.ptcCheckpoint(
        db,
        'session-batch-args',
        workspace,
        { paths: ['ok.txt'], count: ['foo'] },
        signal,
      );
      assert.equal(single.succeeded, 1);
      const item = single.items[0];
      if (!item) throw new Error('缺少结果项');
      const ok = countManyItem(item);
      assert.deepEqual(ok.counts, [2]);
      assert.equal('hits' in ok, false);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批量计数按输入顺序返回、单文件单次读取、单件失败隔离并跨重启增量复用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-batch-order-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  const spy = spyReads();
  try {
    mkdirSync(workspace, { recursive: true });
    const a = 'foo bar foo\nbar foo';
    const b = 'aaaaa';
    const c = '甲乙甲乙甲';
    const d = '{"name":"foo","note":"bar foo","nested":{"x":"zzz"},"secret":"SECRET-DO-NOT-CACHE"}';
    writeFileSync(join(workspace, 'a.txt'), a);
    writeFileSync(join(workspace, 'b.txt'), b);
    writeFileSync(join(workspace, 'c.txt'), c);
    writeFileSync(join(workspace, 'd.txt'), d);
    writeFileSync(join(workspace, 'bad.txt'), Buffer.from([0x66, 0x00, 0x6f, 0x6f]));
    const paths = ['a.txt', 'missing.txt', '../outside.txt', 'b.txt', 'bad.txt', 'c.txt', 'd.txt'];
    const literals = ['foo', 'bar', '甲', 'aa', 'zzz'];
    const expectedReads = ['a.txt', 'missing.txt', 'b.txt', 'bad.txt', 'c.txt', 'd.txt'];
    const signal = new AbortController().signal;

    const first = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-batch', workspace, { paths, count: literals }, signal),
    );
    assert.deepEqual(first.items.map((item) => item.path), [
      'a.txt',
      'missing.txt',
      '(不安全路径)',
      'b.txt',
      'bad.txt',
      'c.txt',
      'd.txt',
    ]);
    assert.equal(first.succeeded, 4);
    assert.equal(first.failed, 3);
    assert.equal(first.cached, 0);
    assertSingleReads(spy.reads, expectedReads);
    spy.reads.length = 0;
    const expected: Record<string, number[]> = {
      'a.txt': [3, 2, 0, 0, 0],
      'b.txt': [0, 0, 0, 2, 0],
      'c.txt': [0, 0, 3, 0, 0],
      'd.txt': [2, 1, 0, 0, 1],
    };
    for (const [index, path] of paths.entries()) {
      const item = first.items[index];
      if (!item) throw new Error('缺少结果项');
      if (Object.hasOwn(expected, path)) {
        const ok = countManyItem(item);
        assert.deepEqual(ok.counts, expected[path]);
        assert.equal(ok.cached, false);
        assert.equal('hits' in ok, false);
      } else {
        failedItem(item);
      }
    }
    assert.equal(failedItem(first.items[1]!).path, 'missing.txt');
    assert.equal(failedItem(first.items[2]!).path, '(不安全路径)');
    assert.equal(failedItem(first.items[4]!).path, 'bad.txt');
    const dump = await withDb(dbFile, async (db) => {
      const rows = storedRows(db);
      return { rows, text: JSON.stringify(rows) };
    });
    assert.equal(dump.rows.length, 4);
    for (const leak of ['foo', 'bar', '甲乙', 'zzz', 'SECRET']) {
      assert.equal(dump.text.includes(leak), false, 'SQLite 不应保存原始文本或查询字面量: ' + leak);
    }

    // Restart: reopen SQLite; every success is reused only after one safe read per file.
    const second = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-batch', workspace, { paths, count: literals }, signal),
    );
    assert.equal(second.cached, 4);
    assert.equal(second.succeeded, 4);
    assert.equal(second.failed, 3);
    assertSingleReads(spy.reads, expectedReads);
    spy.reads.length = 0;
    const secondA = countManyItem(second.items[0]!);
    assert.deepEqual(secondA.counts, expected['a.txt']);
    assert.equal(secondA.cached, true);

    // Same literal set in another order hits the canonical cache and restores input order.
    const reordered = ['zzz', 'aa', '甲', 'bar', 'foo'];
    const third = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-batch', workspace, { paths, count: reordered }, signal),
    );
    assert.equal(third.cached, 4);
    assertSingleReads(spy.reads, expectedReads);
    spy.reads.length = 0;
    assert.deepEqual(countManyItem(third.items[0]!).counts, [0, 0, 0, 2, 3]);
    assert.deepEqual(countManyItem(third.items[3]!).counts, [0, 2, 0, 0, 0]);
    assert.deepEqual(countManyItem(third.items[5]!).counts, [0, 0, 3, 0, 0]);
    assert.deepEqual(countManyItem(third.items[6]!).counts, [1, 0, 0, 1, 2]);
    assert.equal(countManyItem(third.items[0]!).cached, true);

    // Modify one file: only that item is recomputed; unchanged files still hit cache.
    writeFileSync(join(workspace, 'a.txt'), 'bar bar foo');
    const beforeRows = dump.rows;
    const fourth = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-batch', workspace, { paths, count: literals }, signal),
    );
    assert.equal(fourth.cached, 3);
    assert.equal(fourth.succeeded, 4);
    assert.equal(fourth.failed, 3);
    assertSingleReads(spy.reads, expectedReads);
    spy.reads.length = 0;
    const changed = countManyItem(fourth.items[0]!);
    assert.equal(changed.cached, false);
    assert.deepEqual(changed.counts, [1, 2, 0, 0, 0]);
    assert.equal(countManyItem(fourth.items[3]!).cached, true);
    const afterRows = await withDb(dbFile, async (db) => storedRows(db));
    assert.equal(afterRows.length, 4);
    const rowFor = (rows: Record<string, unknown>[], path: string) =>
      rows.find((row) => row.path === path);
    assert.notEqual(rowFor(afterRows, 'a.txt')?.sha256, rowFor(beforeRows, 'a.txt')?.sha256);
    assert.equal(rowFor(afterRows, 'b.txt')?.sha256, rowFor(beforeRows, 'b.txt')?.sha256);
    assert.equal(rowFor(afterRows, 'c.txt')?.sha256, rowFor(beforeRows, 'c.txt')?.sha256);
    assert.equal(rowFor(afterRows, 'd.txt')?.sha256, rowFor(beforeRows, 'd.txt')?.sha256);

    // A cached item must not survive when its file becomes binary.
    writeFileSync(join(workspace, 'b.txt'), Buffer.from([0x66, 0x00, 0x6f, 0x6f]));
    const fifth = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-batch', workspace, { paths, count: literals }, signal),
    );
    assert.equal(fifth.cached, 3);
    assert.equal(fifth.succeeded, 3);
    assert.equal(fifth.failed, 4);
    assertSingleReads(spy.reads, expectedReads);
    failedItem(fifth.items[3]!);
  } finally {
    spy.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('兼容原有 fields 与单字串 count 缓存键并直接复用旧行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-batch-legacy-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const json = '{"id":7}';
    writeFileSync(join(workspace, 'legacy.json'), json);
    const signal = new AbortController().signal;
    const root = new WorkspaceFiles(workspace).root;
    const sha = createHash('sha256').update(json, 'utf8').digest('hex');
    const fieldsParams = createHash('sha256')
      .update(JSON.stringify({ v: 1, mode: 'json_fields', fields: ['id'] }), 'utf8')
      .digest('hex');
    const countParams = createHash('sha256')
      .update(JSON.stringify({ v: 1, mode: 'count', text: 'id' }), 'utf8')
      .digest('hex');

    await withDb(dbFile, async (db) => {
      // Create the table through the public entry, then seed legacy-format rows.
      await checkpoint.ptcCheckpoint(
        db,
        'session-legacy',
        workspace,
        { paths: ['legacy.json'], fields: ['id'] },
        signal,
      );
      db.prepare('DELETE FROM ptc_checkpoints').run();
      const insert = db.prepare(
        'INSERT INTO ptc_checkpoints(sid, root, params, path, sha256, result, updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run('session-legacy', root, fieldsParams, 'legacy.json', sha, '{"value":{"id":999}}', Date.now());
      insert.run('session-legacy', root, countParams, 'legacy.json', sha, '{"hits":42}', Date.now());

      const fields = await checkpoint.ptcCheckpoint(
        db,
        'session-legacy',
        workspace,
        { paths: ['legacy.json'], fields: ['id'] },
        signal,
      );
      const fieldItem = fields.items[0];
      if (!fieldItem || !fieldItem.ok || !('value' in fieldItem)) throw new Error('缺少结果项');
      assert.equal(fieldItem.cached, true);
      assert.deepEqual(fieldItem.value, { id: 999 });

      const count = await checkpoint.ptcCheckpoint(
        db,
        'session-legacy',
        workspace,
        { paths: ['legacy.json'], count: 'id' },
        signal,
      );
      const countItem = count.items[0];
      if (!countItem || !countItem.ok || !('hits' in countItem)) throw new Error('缺少结果项');
      assert.equal(countItem.cached, true);
      assert.equal(countItem.hits, 42);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批处理中止时停止后续读取且不写入中止项', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-batch-abort-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  const controller = new AbortController();
  const reads: string[] = [];
  const original = WorkspaceFiles.prototype.readText;
  WorkspaceFiles.prototype.readText = function (this: WorkspaceFiles, path: string, limit?: number) {
    reads.push(path);
    if (reads.length === 2) controller.abort();
    return original.call(this, path, limit);
  };
  try {
    mkdirSync(workspace, { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < 8; i++) {
      const path = `f${i}.txt`;
      paths.push(path);
      writeFileSync(join(workspace, path), `foo ${i}`);
    }
    await withDb(dbFile, async (db) => {
      await assert.rejects(() =>
        checkpoint.ptcCheckpoint(
          db,
          'session-abort',
          workspace,
          { paths, count: ['foo'] },
          controller.signal,
        ),
      );
      const rows = storedRows(db);
      assert.equal(rows.length, 1);
      assert.ok(['f0.txt', 'f1.txt'].includes(String(rows[0]?.path)));
    });
    assert.equal(reads.length, 2);
  } finally {
    WorkspaceFiles.prototype.readText = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('64 文件批量计数：重启命中与单项改动实测', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-batch-64-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  const spy = spyReads();
  try {
    mkdirSync(join(workspace, 'data'), { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < 64; i++) {
      const path = `data/item-${String(i).padStart(2, '0')}.txt`;
      paths.push(path);
      const line = `alpha ${i} beta ${i % 5} gamma ${i % 3} delta\n`;
      writeFileSync(join(workspace, path), line.repeat(40));
    }
    const literals = ['alpha', 'beta', 'gamma', 'delta'];
    const signal = new AbortController().signal;

    const coldStart = performance.now();
    const cold = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-64', workspace, { paths, count: literals }, signal),
    );
    const coldMs = +(performance.now() - coldStart).toFixed(2);
    assert.equal(cold.succeeded, 64);
    assert.equal(cold.failed, 0);
    assert.equal(cold.cached, 0);
    assert.equal(spy.reads.length, 64);
    for (const [index, item] of cold.items.entries()) {
      const ok = countManyItem(item);
      assert.deepEqual(ok.counts, [40, 40, 40, 40]);
      assert.equal(ok.path, paths[index]);
    }
    spy.reads.length = 0;

    // Simulate a restart with a fresh SQLite connection.
    const warmStart = performance.now();
    const warm = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-64', workspace, { paths, count: literals }, signal),
    );
    const warmMs = +(performance.now() - warmStart).toFixed(2);
    assert.equal(warm.succeeded, 64);
    assert.equal(warm.cached, 64);
    assert.equal(spy.reads.length, 64);
    spy.reads.length = 0;

    writeFileSync(join(workspace, paths[10]!), 'alpha alpha delta\n');
    const changedStart = performance.now();
    const changed = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-64', workspace, { paths, count: literals }, signal),
    );
    const changedMs = +(performance.now() - changedStart).toFixed(2);
    assert.equal(changed.succeeded, 64);
    assert.equal(changed.cached, 63);
    assert.equal(spy.reads.length, 64);
    const changedItem = countManyItem(changed.items[10]!);
    assert.equal(changedItem.cached, false);
    assert.deepEqual(changedItem.counts, [2, 0, 0, 1]);
    for (const index of [0, 9, 11, 63]) {
      const ok = countManyItem(changed.items[index]!);
      assert.equal(ok.cached, true);
      assert.deepEqual(ok.counts, [40, 40, 40, 40]);
    }
    const rows = await withDb(dbFile, async (db) => storedRows(db));
    assert.equal(rows.length, 64);
    t.diagnostic(
      JSON.stringify({
        files: 64,
        literals: literals.length,
        coldMs,
        warmMs,
        changedMs,
        coldCached: cold.cached,
        warmCached: warm.cached,
        changedCached: changed.cached,
        recomputedAfterChange: 64 - changed.cached,
        readsPerRun: 64,
        sqliteRows: rows.length,
      }),
    );
  } finally {
    spy.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});
