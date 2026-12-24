import { strict as assert } from 'node:assert';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as checkpoint from '../src/pi/ptc-checkpoint';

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

function extractItem(item: Item): Extract<Item, { ok: true; value: unknown }> {
  if (!item.ok || !('value' in item)) {
    throw new Error(`预期 JSON 提取成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

function countItem(item: Item): Extract<Item, { ok: true; hits: number }> {
  if (!item.ok || !('hits' in item)) {
    throw new Error(`预期文本计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

function failedItem(item: Item): Extract<Item, { ok: false }> {
  if (item.ok) throw new Error(`预期失败：${item.path}`);
  return item;
}

test('ptcCheckpointTool 只暴露一个受限远程工具', () => {
  assert.deepEqual(Object.keys(checkpoint).sort(), ['ptcCheckpoint', 'ptcCheckpointTool']);
  assert.equal(checkpoint.ptcCheckpointTool.name, 'ptc_checkpoint');
  const schema = checkpoint.ptcCheckpointTool.schema as {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, { maxItems?: number; maxLength?: number }>;
  };
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['paths']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['count', 'fields', 'paths']);
  assert.equal(schema.properties.paths.maxItems, 64);
  assert.equal(schema.properties.fields.maxItems, 16);
  assert.equal(schema.properties.count.maxLength, 200);
});

test('64 项中 3 项失败、修改 1 项并跨重新打开数据库复用其余结果', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-checkpoint-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(join(workspace, 'data'), { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < 64; i++) {
      const path = `data/item-${String(i).padStart(2, '0')}.json`;
      paths.push(path);
      if (i === 40) continue;
      if (i === 5) writeFileSync(join(workspace, path), '{broken');
      else if (i === 17) writeFileSync(join(workspace, path), Buffer.from([0x7b, 0x00, 0x7d]));
      else {
        writeFileSync(
          join(workspace, path),
          JSON.stringify({ id: i, name: `item-${i}`, secret: `SECRET-${i}`, nested: { hidden: true } }),
        );
      }
    }
    const args: Record<string, unknown> = { paths, fields: ['id', 'name'] };
    const signal = new AbortController().signal;
    const bad = new Set([5, 17, 40]);

    const first = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-a', workspace, args, signal),
    );
    assert.equal(first.items.length, 64);
    assert.equal(first.succeeded, 61);
    assert.equal(first.failed, 3);
    assert.equal(first.cached, 0);
    assert.ok(first.elapsedMs >= 0);
    assert.deepEqual(
      first.items.map((item) => item.path),
      paths,
    );
    for (let i = 0; i < 64; i++) {
      const item = first.items[i];
      if (!item) throw new Error('缺少结果项');
      if (bad.has(i)) {
        const failed = failedItem(item);
        assert.equal(failed.path, paths[i]);
        assert.ok(failed.error.length > 0);
      } else {
        const ok = extractItem(item);
        assert.equal(ok.cached, false);
        assert.match(ok.sha256, /^[a-f0-9]{64}$/);
        assert.deepEqual(ok.value, { id: i, name: `item-${i}` });
      }
    }

    const stored = await withDb(dbFile, async (db) => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM ptc_checkpoints').get();
      return { n: Number(count?.n), rows: storedRows(db) };
    });
    assert.equal(stored.n, 61);
    const dump = JSON.stringify(stored.rows);
    assert.equal(dump.includes('SECRET-'), false);
    assert.equal(dump.includes('hidden'), false);
    assert.equal(dump.includes('nested'), false);

    // Reopen the database: successes are reused only after the file is safely read again.
    const second = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-a', workspace, args, signal),
    );
    assert.equal(second.succeeded, 61);
    assert.equal(second.failed, 3);
    assert.equal(second.cached, 61);
    assert.deepEqual(
      second.items.map((item) => item.path),
      paths,
    );
    for (let i = 0; i < 64; i++) {
      const item = second.items[i];
      if (!item) throw new Error('缺少结果项');
      if (bad.has(i)) failedItem(item);
      else {
        const ok = extractItem(item);
        assert.equal(ok.cached, true);
        assert.deepEqual(ok.value, { id: i, name: `item-${i}` });
      }
    }

    writeFileSync(
      join(workspace, 'data/item-10.json'),
      JSON.stringify({ id: 999, name: 'changed', secret: 'SECRET-new', nested: { hidden: true } }),
    );
    const third = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-a', workspace, args, signal),
    );
    assert.equal(third.succeeded, 61);
    assert.equal(third.failed, 3);
    assert.equal(third.cached, 60);
    const changed = third.items[10];
    if (!changed) throw new Error('缺少结果项');
    const changedOk = extractItem(changed);
    assert.equal(changedOk.cached, false);
    assert.deepEqual(changedOk.value, { id: 999, name: 'changed' });
    const unchanged = third.items[0];
    if (!unchanged) throw new Error('缺少结果项');
    assert.equal(extractItem(unchanged).cached, true);
    for (const index of bad) {
      const item = third.items[index];
      if (!item) throw new Error('缺少结果项');
      failedItem(item);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('文本计数按非重叠命中并校验实际文件摘要', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-checkpoint-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(join(workspace, 'notes'), { recursive: true });
    writeFileSync(join(workspace, 'notes/a.txt'), 'foo bar foo\nfoo');
    writeFileSync(join(workspace, 'notes/b.txt'), 'aaaaa');
    const signal = new AbortController().signal;
    const paths = ['notes/a.txt', 'notes/missing.txt', 'notes/b.txt'];
    const args: Record<string, unknown> = { paths, count: 'foo' };

    const first = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-count', workspace, args, signal),
    );
    assert.deepEqual(
      first.items.map((item) => item.path),
      paths,
    );
    assert.equal(first.succeeded, 2);
    assert.equal(first.failed, 1);
    assert.equal(first.cached, 0);
    const a = first.items[0];
    const missing = first.items[1];
    const b = first.items[2];
    if (!a || !missing || !b) throw new Error('缺少结果项');
    assert.equal(countItem(a).hits, 3);
    failedItem(missing);
    assert.equal(countItem(b).hits, 0);

    const dump = await withDb(dbFile, async (db) => JSON.stringify(storedRows(db)));
    assert.equal(dump.includes('foo'), false);

    const second = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-count', workspace, args, signal),
    );
    assert.equal(second.cached, 2);
    assert.equal(second.failed, 1);
    const secondA = second.items[0];
    if (!secondA) throw new Error('缺少结果项');
    const secondAOk = countItem(secondA);
    assert.equal(secondAOk.cached, true);
    assert.equal(secondAOk.hits, 3);

    writeFileSync(join(workspace, 'notes/a.txt'), 'foo');
    const third = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-count', workspace, args, signal),
    );
    const thirdA = third.items[0];
    const thirdB = third.items[2];
    if (!thirdA || !thirdB) throw new Error('缺少结果项');
    const thirdAOk = countItem(thirdA);
    assert.equal(thirdAOk.hits, 1);
    assert.equal(thirdAOk.cached, false);
    assert.equal(countItem(thirdB).cached, true);

    // A cached text result must not survive when the actual file becomes binary.
    writeFileSync(join(workspace, 'notes/b.txt'), Buffer.from([0x66, 0x00, 0x6f, 0x6f]));
    const fourth = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-count', workspace, args, signal),
    );
    assert.equal(fourth.succeeded, 1);
    assert.equal(fourth.failed, 2);
    assert.equal(fourth.cached, 1);
    assert.deepEqual(
      fourth.items.map((item) => item.path),
      paths,
    );
    const fourthB = fourth.items[2];
    if (!fourthB) throw new Error('缺少结果项');
    failedItem(fourthB);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('沿用 read 安全边界且不缓存失败项', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-checkpoint-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(join(workspace, '.git'), { recursive: true });
    mkdirSync(join(workspace, 'folder'));
    const outside = join(dir, 'outside.json');
    writeFileSync(outside, '{"id":1,"secret":"OUTSIDE_SECRET"}');
    writeFileSync(join(workspace, 'ok.json'), '{"id":7,"name":"ok","secret":"SECRET-IN"}');
    writeFileSync(join(workspace, '.git/config.json'), '{"id":8}');
    writeFileSync(join(workspace, 'binary.json'), Buffer.from([0x7b, 0x00, 0x7d]));
    writeFileSync(join(workspace, 'big.json'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    symlinkSync('ok.json', join(workspace, 'link-inside.json'));
    symlinkSync(outside, join(workspace, 'link-outside.json'));
    writeFileSync(join(workspace, 'hard-a.json'), '{"id":10}');
    linkSync(join(workspace, 'hard-a.json'), join(workspace, 'hard-b.json'));

    const unsafe = ['../outside.json', join(workspace, 'ok.json'), '.git/config.json'];
    const safeFailures = [
      'link-inside.json',
      'link-outside.json',
      'binary.json',
      'big.json',
      'hard-a.json',
      'hard-b.json',
      'folder',
      'missing.json',
    ];
    const paths = ['ok.json', ...unsafe, ...safeFailures];
    const signal = new AbortController().signal;
    const result = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-sec', workspace, { paths, fields: ['id'] }, signal),
    );
    assert.equal(result.items.length, paths.length);
    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, paths.length - 1);
    assert.equal(result.cached, 0);
    const ok = result.items[0];
    if (!ok) throw new Error('缺少结果项');
    assert.deepEqual(extractItem(ok).value, { id: 7 });
    for (const index of [1, 2, 3]) {
      const item = result.items[index];
      if (!item) throw new Error('缺少结果项');
      const failed = failedItem(item);
      assert.equal(failed.path, '(不安全路径)');
      assert.ok(failed.error.length > 0);
    }
    for (const offset of safeFailures.keys()) {
      const index = 4 + offset;
      const item = result.items[index];
      if (!item) throw new Error('缺少结果项');
      const failed = failedItem(item);
      assert.equal(failed.path, safeFailures[offset]);
      assert.ok(failed.error.length > 0);
    }
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('OUTSIDE_SECRET'), false);
    assert.equal(serialized.includes('SECRET-IN'), false);
    assert.equal(serialized.includes(outside), false);

    const stored = await withDb(dbFile, async (db) => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM ptc_checkpoints').get();
      return { n: Number(count?.n), rows: storedRows(db) };
    });
    assert.equal(stored.n, 1);
    assert.equal(JSON.stringify(stored.rows).includes('OUTSIDE_SECRET'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('结果受限、字段缺失与非简单值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-checkpoint-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const long = 'x'.repeat(600);
    writeFileSync(join(workspace, 'long.json'), JSON.stringify({ long, nil: null, obj: { a: 1 } }));
    writeFileSync(join(workspace, 'broken.json'), '{"secret":"LEAK_SECRET"');
    const signal = new AbortController().signal;
    const args: Record<string, unknown> = { paths: ['long.json'], fields: ['long', 'absent', 'nil'] };

    const first = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-limit', workspace, args, signal),
    );
    const firstItem = first.items[0];
    if (!firstItem) throw new Error('缺少结果项');
    const ok = extractItem(firstItem);
    assert.equal(ok.value.long, 'x'.repeat(500));
    assert.equal(ok.value.absent, null);
    assert.equal(ok.value.nil, null);
    assert.deepEqual(ok.missing, ['absent']);
    assert.deepEqual(ok.truncated, ['long']);
    assert.equal(ok.cached, false);

    const second = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-limit', workspace, args, signal),
    );
    const secondItem = second.items[0];
    if (!secondItem) throw new Error('缺少结果项');
    const restored = extractItem(secondItem);
    assert.equal(restored.cached, true);
    assert.equal(restored.value.long, 'x'.repeat(500));
    assert.deepEqual(restored.missing, ['absent']);
    assert.deepEqual(restored.truncated, ['long']);

    const nonSimple = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-limit',
        workspace,
        { paths: ['long.json'], fields: ['obj'] },
        signal,
      ),
    );
    const nonSimpleItem = nonSimple.items[0];
    if (!nonSimpleItem) throw new Error('缺少结果项');
    assert.match(failedItem(nonSimpleItem).error, /不是简单值/);

    const broken = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-limit',
        workspace,
        { paths: ['broken.json'], fields: ['id'] },
        signal,
      ),
    );
    const brokenItem = broken.items[0];
    if (!brokenItem) throw new Error('缺少结果项');
    const brokenFailure = failedItem(brokenItem);
    assert.equal(brokenFailure.error, 'JSON 解析失败');
    assert.equal(brokenFailure.error.includes('LEAK_SECRET'), false);

    const stored = await withDb(dbFile, async (db) => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM ptc_checkpoints').get();
      return { n: Number(count?.n), rows: storedRows(db) };
    });
    assert.equal(stored.n, 1);
    assert.equal(JSON.stringify(stored.rows).includes('LEAK_SECRET'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('参数校验与中止', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-checkpoint-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'ok.json'), '{"id":1}');
    const signal = new AbortController().signal;
    const invalid: Record<string, unknown>[] = [
      { paths: Array.from({ length: 65 }, (_, i) => `f${i}.json`), fields: ['id'] },
      { paths: ['ok.json'] },
      { paths: ['ok.json'], fields: ['id'], count: 'x' },
      { paths: ['ok.json'], fields: ['id'], extra: true },
      { paths: ['ok.json'], fields: [] },
      { paths: ['ok.json'], fields: Array.from({ length: 17 }, (_, i) => `f${i}`) },
      { paths: ['ok.json'], fields: ['id', 'id'] },
      { paths: [1] },
      { paths: [], fields: ['id'] },
      { paths: ['ok.json'], count: '' },
      { paths: ['ok.json'], count: 'x'.repeat(201) },
    ];
    await withDb(dbFile, async (db) => {
      for (const args of invalid) {
        await assert.rejects(() => checkpoint.ptcCheckpoint(db, 'session-args', workspace, args, signal));
      }
      const aborted = new AbortController();
      aborted.abort();
      await assert.rejects(() =>
        checkpoint.ptcCheckpoint(
          db,
          'session-args',
          workspace,
          { paths: ['ok.json'], fields: ['id'] },
          aborted.signal,
        ),
      );
      const ok = await checkpoint.ptcCheckpoint(
        db,
        'session-args',
        workspace,
        { paths: ['ok.json'], fields: ['id'] },
        signal,
      );
      assert.equal(ok.succeeded, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
