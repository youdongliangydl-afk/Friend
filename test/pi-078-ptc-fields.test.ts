import { strict as assert } from 'node:assert';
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

test('字段子集复用完整超集，保持顺序、缺失与截断属性', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-fields-subset-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const long = 'x'.repeat(600);
    const clipped = 'x'.repeat(500);
    writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 1, name: 'item', long, nil: null }));
    const signal = new AbortController().signal;

    const cold = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name', 'absent', 'long'] },
        signal,
      ),
    );
    assert.equal(cold.cached, 0);
    const first = extractItem(cold.items[0]!);
    assert.equal(first.cached, false);
    assert.deepEqual(first.value, { id: 1, name: 'item', absent: null, long: clipped });
    assert.deepEqual(first.missing, ['absent']);
    assert.deepEqual(first.truncated, ['long']);

    // Reopen and request a subset in a different order: single superset row is reused.
    const subset = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['long', 'name'] },
        signal,
      ),
    );
    assert.equal(subset.cached, 1);
    const sub = extractItem(subset.items[0]!);
    assert.equal(sub.cached, true);
    assert.deepEqual(Object.keys(sub.value as Record<string, unknown>), ['long', 'name']);
    assert.equal((sub.value as Record<string, string>).long, 'x'.repeat(500));
    assert.equal((sub.value as Record<string, string>).name, 'item');
    assert.equal('missing' in sub, false);
    assert.deepEqual(sub.truncated, ['long']);

    // Missing is restored only for requested fields that were absent.
    const withMissing = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['absent', 'id'] },
        signal,
      ),
    );
    assert.equal(withMissing.cached, 1);
    const miss = extractItem(withMissing.items[0]!);
    assert.deepEqual(Object.keys(miss.value as Record<string, unknown>), ['absent', 'id']);
    assert.deepEqual(miss.value, { absent: null, id: 1 });
    assert.deepEqual(miss.missing, ['absent']);
    assert.equal('truncated' in miss, false);

    // Exact parameter set keeps exact-hit priority after a subset request.
    const exact = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name', 'absent', 'long'] },
        signal,
      ),
    );
    assert.equal(exact.cached, 1);
    assert.deepEqual(extractItem(exact.items[0]!).missing, ['absent']);
    assert.deepEqual(extractItem(exact.items[0]!).truncated, ['long']);

    // No previous projection has nil, so the first request needs a fresh extraction.
    const mixed = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['name', 'nil'] },
        signal,
      ),
    );
    assert.equal(mixed.cached, 0);
    assert.deepEqual(extractItem(mixed.items[0]!).value, { name: 'item', nil: null });

    // The new projection supplies nil while the earlier one supplies id.
    const combined = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs',
        workspace,
        { paths: ['doc.json'], fields: ['name', 'nil', 'id'] },
        signal,
      ),
    );
    assert.equal(combined.cached, 1);
    assert.equal(extractItem(combined.items[0]!).missing, undefined);
    assert.deepEqual(extractItem(combined.items[0]!).value, { name: 'item', nil: null, id: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('字段复用不跨会话与工作区，修改后按 sha 失效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-fields-scope-'));
  const workspace = join(dir, 'workspace');
  const otherWorkspace = join(dir, 'other-workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(otherWorkspace, { recursive: true });
    const content = JSON.stringify({ id: 1, name: 'item', extra: 'SECRET' });
    writeFileSync(join(workspace, 'doc.json'), content);
    writeFileSync(join(otherWorkspace, 'doc.json'), content);
    const signal = new AbortController().signal;

    const cold = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs1',
        workspace,
        { paths: ['doc.json'], fields: ['id', 'name'] },
        signal,
      ),
    );
    assert.equal(cold.cached, 0);

    const sameSession = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs1',
        workspace,
        { paths: ['doc.json'], fields: ['name'] },
        signal,
      ),
    );
    assert.equal(sameSession.cached, 1);
    assert.deepEqual(extractItem(sameSession.items[0]!).value, { name: 'item' });

    const otherSession = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs2',
        workspace,
        { paths: ['doc.json'], fields: ['name'] },
        signal,
      ),
    );
    assert.equal(otherSession.cached, 0);
    assert.deepEqual(extractItem(otherSession.items[0]!).value, { name: 'item' });

    const otherRoot = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs1',
        otherWorkspace,
        { paths: ['doc.json'], fields: ['name'] },
        signal,
      ),
    );
    assert.equal(otherRoot.cached, 0);
    assert.deepEqual(extractItem(otherRoot.items[0]!).value, { name: 'item' });

    // Modify the file: old sha superset must not be reused for the new content.
    writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 2, name: 'changed' }));
    const modified = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-fs1',
        workspace,
        { paths: ['doc.json'], fields: ['name', 'id'] },
        signal,
      ),
    );
    assert.equal(modified.cached, 0);
    assert.deepEqual(extractItem(modified.items[0]!).value, { name: 'changed', id: 2 });

    const fresh = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-fs1', workspace, { paths: ['doc.json'], fields: ['id'] }, signal),
    );
    assert.equal(fresh.cached, 1);
    assert.deepEqual(extractItem(fresh.items[0]!).value, { id: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏字段缓存行被拒绝并在精确与子集请求下重算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-fields-corrupt-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const long = 'x'.repeat(600);
    writeFileSync(join(workspace, 'doc.json'), JSON.stringify({ id: 7, name: 'item', long }));
    const signal = new AbortController().signal;
    const damaged: Array<{ result: string; fields: string[]; expected: Record<string, unknown> }> = [
      {
        result: JSON.stringify({ value: { id: 1, name: 'x' }, missing: ['id'] }),
        fields: ['id'],
        expected: { id: 7 },
      },
      {
        result: JSON.stringify({ value: { id: 1, name: 'x' }, truncated: ['name'] }),
        fields: ['name'],
        expected: { name: 'item' },
      },
      {
        result: JSON.stringify({ value: { id: null }, missing: ['id'], truncated: ['id'] }),
        fields: ['id'],
        expected: { id: 7 },
      },
      {
        result: JSON.stringify({ value: { id: 1 }, missing: ['id', 'id'] }),
        fields: ['id'],
        expected: { id: 7 },
      },
      {
        result: JSON.stringify({ value: { name: { nested: true } } }),
        fields: ['name'],
        expected: { name: 'item' },
      },
      {
        result: JSON.stringify({ value: { name: 'y'.repeat(501) } }),
        fields: ['name'],
        expected: { name: 'item' },
      },
      {
        result: JSON.stringify({ k: 'count_literals_v1', counts: [1], hits: 1, lits: {} }),
        fields: ['name'],
        expected: { name: 'item' },
      },
      {
        result: JSON.stringify({ value: { long: 'z'.repeat(500) }, truncated: ['long'], extra: 1 }),
        fields: ['long'],
        expected: { long: 'x'.repeat(500) },
      },
    ];

    await withDb(dbFile, async (db) => {
      for (let index = 0; index < damaged.length; index++) {
        const entry = damaged[index]!;
        const sid = `session-damaged-${index}`;
        const cold = await checkpoint.ptcCheckpoint(
          db,
          sid,
          workspace,
          { paths: ['doc.json'], fields: entry.fields },
          signal,
        );
        assert.equal(cold.cached, 0);
        db.prepare('UPDATE ptc_checkpoints SET result = ? WHERE sid = ? AND path = ?').run(
          entry.result,
          sid,
          'doc.json',
        );
        const exact = await checkpoint.ptcCheckpoint(
          db,
          sid,
          workspace,
          { paths: ['doc.json'], fields: entry.fields },
          signal,
        );
        assert.equal(exact.cached, 0, `精确命中不应复用损坏行 #${index}`);
        assert.deepEqual(extractItem(exact.items[0]!).value, entry.expected);

        // Damage again and ask for a subset from a superset row.
        db.prepare('UPDATE ptc_checkpoints SET result = ? WHERE sid = ? AND path = ?').run(
          entry.result,
          sid,
          'doc.json',
        );
        const subset = await checkpoint.ptcCheckpoint(
          db,
          sid,
          workspace,
          { paths: ['doc.json'], fields: ['name'] },
          signal,
        );
        assert.equal(subset.cached, 0, `子集请求不应复用损坏行 #${index}`);
        assert.deepEqual(extractItem(subset.items[0]!).value, { name: 'item' });
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
