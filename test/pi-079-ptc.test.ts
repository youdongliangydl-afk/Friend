import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

function extractItem(item: Item): Extract<Item, { ok: true; value: unknown }> {
  if (!item.ok || !('value' in item)) {
    throw new Error(`预期 JSON 提取成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

/** Matches the implementation's persisted params digest for json_fields requests. */
function fieldsParams(fields: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, mode: 'json_fields', fields: [...fields].sort() }), 'utf8')
    .digest('hex');
}

function tamperRow(db: DatabaseSync, sid: string, path: string, fields: string[], result: unknown): void {
  const updated = db
    .prepare('UPDATE ptc_checkpoints SET result = ? WHERE sid = ? AND path = ? AND params = ?')
    .run(JSON.stringify(result), sid, path, fieldsParams(fields));
  assert.equal(Number(updated.changes), 1, '应更新到已有缓存行');
}

test('合并多个历史字段投影形成新子集，保持顺序、缺失与截断诊断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-079-merge-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const clipped = 'x'.repeat(500);
    writeFileSync(
      join(workspace, 'doc.json'),
      JSON.stringify({ id: 1, name: 'item', long: 'x'.repeat(600), nil: null }),
    );
    const signal = new AbortController().signal;

    const coldA = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-merge',
        workspace,
        { paths: ['doc.json'], fields: ['id'] },
        signal,
      ),
    );
    assert.equal(coldA.cached, 0);
    const coldB = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-merge',
        workspace,
        { paths: ['doc.json'], fields: ['name', 'long'] },
        signal,
      ),
    );
    assert.equal(coldB.cached, 0);
    const coldC = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-merge',
        workspace,
        { paths: ['doc.json'], fields: ['absent'] },
        signal,
      ),
    );
    assert.equal(coldC.cached, 0);
    assert.deepEqual(extractItem(coldC.items[0]!).value, { absent: null });

    // No single historical row covers all four fields; three valid projections combine.
    const merged = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-merge',
        workspace,
        { paths: ['doc.json'], fields: ['absent', 'id', 'long', 'name'] },
        signal,
      ),
    );
    assert.deepEqual(Object.keys(merged).sort(), ['cached', 'elapsedMs', 'failed', 'items', 'succeeded']);
    assert.equal(merged.countedLiterals, undefined);
    assert.equal(merged.succeeded, 1);
    assert.equal(merged.failed, 0);
    assert.equal(merged.cached, 1);
    const combined = extractItem(merged.items[0]!);
    assert.equal(combined.cached, true);
    assert.deepEqual(Object.keys(combined).sort(), [
      'cached',
      'missing',
      'ok',
      'path',
      'sha256',
      'truncated',
      'value',
    ]);
    assert.deepEqual(Object.keys(combined.value as Record<string, unknown>), [
      'absent',
      'id',
      'long',
      'name',
    ]);
    assert.deepEqual(combined.value, { absent: null, id: 1, long: clipped, name: 'item' });
    assert.deepEqual(combined.missing, ['absent']);
    assert.deepEqual(combined.truncated, ['long']);

    // A different request order is reflected in the combined output order.
    const reordered = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-merge',
        workspace,
        { paths: ['doc.json'], fields: ['long', 'absent'] },
        signal,
      ),
    );
    assert.equal(reordered.cached, 1);
    const reorderedItem = extractItem(reordered.items[0]!);
    assert.deepEqual(Object.keys(reorderedItem.value as Record<string, unknown>), ['long', 'absent']);
    assert.deepEqual(reorderedItem.value, { long: clipped, absent: null });
    assert.deepEqual(reorderedItem.missing, ['absent']);
    assert.deepEqual(reorderedItem.truncated, ['long']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('投影值或诊断状态冲突时整体回退重算，随后写入新的完整行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-079-conflict-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const clipped = 'x'.repeat(500);
    writeFileSync(
      join(workspace, 'doc.json'),
      JSON.stringify({ id: 7, name: 'item', long: 'x'.repeat(600) }),
    );
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      for (const fields of [['id', 'name'], ['long'], ['name', 'absent']]) {
        const result = await checkpoint.ptcCheckpoint(
          db,
          'session-conflict',
          workspace,
          { paths: ['doc.json'], fields },
          signal,
        );
        assert.equal(result.cached, 0);
      }
      tamperRow(db, 'session-conflict', 'doc.json', ['name', 'absent'], {
        value: { name: 'CONFLICT', absent: null },
        missing: ['absent'],
      });

      const conflicted = await checkpoint.ptcCheckpoint(
        db,
        'session-conflict',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name', 'long', 'absent'] },
        signal,
      );
      assert.equal(conflicted.cached, 0);
      assert.deepEqual(Object.keys(conflicted).sort(), [
        'cached',
        'elapsedMs',
        'failed',
        'items',
        'succeeded',
      ]);
      const item = extractItem(conflicted.items[0]!);
      assert.equal(item.cached, false);
      assert.deepEqual(item.value, { id: 7, name: 'item', long: clipped, absent: null });
      assert.deepEqual(item.missing, ['absent']);
      assert.deepEqual(item.truncated, ['long']);

      // The fallback persisted a complete row, so an identical retry is an exact hit.
      const retried = await checkpoint.ptcCheckpoint(
        db,
        'session-conflict',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name', 'long', 'absent'] },
        signal,
      );
      assert.equal(retried.cached, 1);
      assert.deepEqual(extractItem(retried.items[0]!).value, {
        id: 7,
        name: 'item',
        long: clipped,
        absent: null,
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺失/截断诊断冲突与损坏投影不参与组合，字段不全则回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-079-integrity-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 1, nil: null }));
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      // Same null value but one row marks the field missing; that is a diagnostic conflict.
      await checkpoint.ptcCheckpoint(
        db,
        'session-meta',
        workspace,
        { paths: ['doc.json'], fields: ['nil'] },
        signal,
      );
      await checkpoint.ptcCheckpoint(
        db,
        'session-meta',
        workspace,
        { paths: ['doc.json'], fields: ['id'] },
        signal,
      );
      tamperRow(db, 'session-meta', 'doc.json', ['id'], {
        value: { id: 1, nil: null },
        missing: ['nil'],
      });
      const metaConflict = await checkpoint.ptcCheckpoint(
        db,
        'session-meta',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'nil'] },
        signal,
      );
      assert.equal(metaConflict.cached, 0);
      const metaItem = extractItem(metaConflict.items[0]!);
      assert.deepEqual(metaItem.value, { id: 1, nil: null });
      assert.equal('missing' in metaItem, false);

      // A structurally damaged row is skipped; remaining coverage is incomplete -> fallback.
      await checkpoint.ptcCheckpoint(
        db,
        'session-damaged',
        workspace,
        { paths: ['doc.json'], fields: ['id'] },
        signal,
      );
      await checkpoint.ptcCheckpoint(
        db,
        'session-damaged',
        workspace,
        { paths: ['doc.json'], fields: ['nil'] },
        signal,
      );
      tamperRow(db, 'session-damaged', 'doc.json', ['nil'], {
        value: { nil: { nested: true } },
      });
      const damaged = await checkpoint.ptcCheckpoint(
        db,
        'session-damaged',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'nil'] },
        signal,
      );
      assert.equal(damaged.cached, 0);
      assert.deepEqual(extractItem(damaged.items[0]!).value, { id: 1, nil: null });

      // Valid rows from other sessions never contribute to this session's subset.
      await checkpoint.ptcCheckpoint(
        db,
        'session-left',
        workspace,
        { paths: ['doc.json'], fields: ['id'] },
        signal,
      );
      await checkpoint.ptcCheckpoint(
        db,
        'session-right',
        workspace,
        { paths: ['doc.json'], fields: ['nil'] },
        signal,
      );
      const crossSession = await checkpoint.ptcCheckpoint(
        db,
        'session-left',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'nil'] },
        signal,
      );
      assert.equal(crossSession.cached, 0);
      assert.deepEqual(extractItem(crossSession.items[0]!).value, { id: 1, nil: null });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('文件版本变化后旧投影不参与组合，同版本子集仍可复用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-079-version-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 1, name: 'item' }));
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      const first = await checkpoint.ptcCheckpoint(
        db,
        'session-version',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name'] },
        signal,
      );
      assert.equal(first.cached, 0);

      writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 2, name: 'changed' }));
      const stale = await checkpoint.ptcCheckpoint(
        db,
        'session-version',
        workspace,
        { paths: ['doc.json'], fields: ['name'] },
        signal,
      );
      assert.equal(stale.cached, 0);
      assert.deepEqual(extractItem(stale.items[0]!).value, { name: 'changed' });

      // Only projections of the current sha256 may be combined into a new subset.
      const fresh = await checkpoint.ptcCheckpoint(
        db,
        'session-version',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name'] },
        signal,
      );
      assert.equal(fresh.cached, 0);
      assert.deepEqual(extractItem(fresh.items[0]!).value, { id: 2, name: 'changed' });

      const subset = await checkpoint.ptcCheckpoint(
        db,
        'session-version',
        workspace,
        { paths: ['doc.json'], fields: ['name'] },
        signal,
      );
      assert.equal(subset.cached, 1);
      assert.deepEqual(extractItem(subset.items[0]!).value, { name: 'changed' });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
