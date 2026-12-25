import { compactCheckpointEvidence } from '../src/pi/read-evidence';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseCheckpoint } from '../src/pi/ptc-receipt';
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

function countParams(literal: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, mode: 'count', text: literal }), 'utf8')
    .digest('hex');
}

function storedRows(db: DatabaseSync): Record<string, unknown>[] {
  return db
    .prepare(
      'SELECT sid, root, params, path, sha256, result, updated FROM ptc_checkpoints ORDER BY params, path',
    )
    .all()
    .map((row) => ({ ...row }));
}

function countItem(item: Item): { hits: number; cached: boolean } {
  if (!item.ok || !('hits' in item)) {
    throw new Error(`预期文本计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return { hits: item.hits, cached: item.cached };
}

function countManyCounts(item: Item): { counts: number[]; cached: boolean } {
  if (!item.ok || !('counts' in item)) {
    throw new Error(`预期批量计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return { counts: item.counts, cached: item.cached };
}

test('count_many 批量复用旧标量行与跨批次计数，命中不写库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-087-batch-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'alpha beta alpha gamma');
    writeFileSync(join(workspace, 'b.txt'), 'beta gamma gamma');
    writeFileSync(join(workspace, 'c.txt'), 'alpha');
    const paths = ['a.txt', 'b.txt', 'c.txt'];
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      const alpha = await checkpoint.ptcCheckpoint(db, 's-batch', workspace, { paths, count: 'alpha' }, signal);
      assert.equal(alpha.cached, 0);
      assert.deepEqual(
        alpha.items.map((item) => countItem(item).hits),
        [2, 0, 1],
      );

      // Downgrade these rows to the legacy scalar shape without the count marker/lits map.
      const select = db.prepare('SELECT result FROM ptc_checkpoints WHERE sid = ? AND path = ? AND params = ?');
      const update = db.prepare(
        'UPDATE ptc_checkpoints SET result = ? WHERE sid = ? AND path = ? AND params = ?',
      );
      for (const path of paths) {
        const row = select.get('s-batch', path, countParams('alpha'));
        if (!row || typeof row.result !== 'string') throw new Error('缺少旧标量缓存行');
        const hits = (JSON.parse(row.result) as { hits: number }).hits;
        update.run(JSON.stringify({ hits }), 's-batch', path, countParams('alpha'));
      }

      const beta = await checkpoint.ptcCheckpoint(db, 's-batch', workspace, { paths, count: 'beta' }, signal);
      assert.equal(beta.cached, 0);
      const seeded = await checkpoint.ptcCheckpoint(
        db,
        's-batch',
        workspace,
        { paths, count: ['gamma', 'delta'] },
        signal,
      );
      assert.equal(seeded.cached, 0);

      const before = storedRows(db);
      const reused = await checkpoint.ptcCheckpoint(
        db,
        's-batch',
        workspace,
        { paths, count: ['delta', 'alpha', 'gamma', 'beta'] },
        signal,
      );
      assert.equal(reused.succeeded, 3);
      assert.equal(reused.failed, 0);
      assert.equal(reused.cached, 3);
      assert.deepEqual(reused.countedLiterals, ['delta', 'alpha', 'gamma', 'beta']);
      assert.deepEqual(reused.totals, { counts: [0, 3, 3, 2] });
      assert.deepEqual(
        reused.items.map((item) => countManyCounts(item).counts),
        [
          [0, 2, 1, 1],
          [0, 0, 2, 1],
          [0, 1, 0, 0],
        ],
      );
      assert.ok(reused.items.every((item) => countManyCounts(item).cached));
      // A fully reused request reads only; no row, sha or updated timestamp changes.
      assert.deepEqual(storedRows(db), before);

      // Another session with the same workspace must not reuse these rows.
      const isolated = await checkpoint.ptcCheckpoint(
        db,
        's-other',
        workspace,
        { paths, count: 'alpha' },
        signal,
      );
      assert.equal(isolated.cached, 0);
      assert.deepEqual(
        isolated.items.map((item) => countItem(item).hits),
        [2, 0, 1],
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('count_many 单次批量查询复用 16 个字面量缓存且内容变化只失效对应文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-087-many-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    const literals = Array.from({ length: 16 }, (_, index) => `w${String(index).padStart(2, '0')}`);
    const tokens = literals.map((literal) => `#${literal}#`);
    writeFileSync(join(workspace, 'doc.txt'), `${tokens.join(' ')} ${tokens.join(' ')}`);
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      for (const literal of literals) {
        const seeded = await checkpoint.ptcCheckpoint(
          db,
          's-many',
          workspace,
          { paths: ['doc.txt'], count: literal },
          signal,
        );
        assert.equal(seeded.cached, 0);
        assert.equal(countItem(seeded.items[0]!).hits, 2);
      }
      const before = storedRows(db);
      const reversed = [...literals].reverse();
      const reused = await checkpoint.ptcCheckpoint(
        db,
        's-many',
        workspace,
        { paths: ['doc.txt'], count: reversed },
        signal,
      );
      assert.equal(reused.cached, 1);
      assert.equal(countManyCounts(reused.items[0]!).cached, true);
      assert.deepEqual(countManyCounts(reused.items[0]!).counts, new Array(16).fill(2));
      assert.deepEqual(reused.countedLiterals, reversed);
      assert.deepEqual(storedRows(db), before);

      writeFileSync(join(workspace, 'doc.txt'), '#w00# #w00#');
      const changed = await checkpoint.ptcCheckpoint(
        db,
        's-many',
        workspace,
        { paths: ['doc.txt'], count: ['w00', 'w01'] },
        signal,
      );
      assert.equal(changed.cached, 0);
      assert.equal(countManyCounts(changed.items[0]!).cached, false);
      assert.deepEqual(countManyCounts(changed.items[0]!).counts, [2, 0]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('单字面量引号零结果按文件顺序返回历史 relatedCount，不改变原统计与缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-087-related-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'one.txt'), '合格 合格 其它');
    writeFileSync(join(workspace, 'two.txt'), '其它');
    writeFileSync(join(workspace, 'three.txt'), '合格');
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      // Seed the unquoted literal through a batch, so the hint crosses batch boundaries.
      const seed = await checkpoint.ptcCheckpoint(
        db,
        's-quote',
        workspace,
        { paths: ['one.txt', 'two.txt', 'three.txt'], count: ['合格', '其它'] },
        signal,
      );
      assert.equal(seed.cached, 0);

      const paths = ['two.txt', 'one.txt', 'three.txt'];
      const wrapped = await checkpoint.ptcCheckpoint(
        db,
        's-quote',
        workspace,
        { paths, count: '"合格"' },
        signal,
      );
      assert.equal(wrapped.succeeded, 3);
      assert.equal(wrapped.failed, 0);
      assert.equal(wrapped.cached, 0);
      assert.deepEqual(wrapped.countedLiterals, ['"合格"']);
      assert.deepEqual(wrapped.totals, { counts: [0] });
      assert.deepEqual(
        wrapped.items.map((item) => countItem(item)),
        [
          { hits: 0, cached: false },
          { hits: 0, cached: false },
          { hits: 0, cached: false },
        ],
      );
      const related = wrapped.relatedCount;
      if (!related) throw new Error('缺少 relatedCount');
      const receipt = {
        id: 'p',
        at: 1,
        role: 'tool' as const,
        tool: 'ptc_checkpoint',
        text: JSON.stringify(wrapped),
      };
      assert.deepEqual(parseCheckpoint(receipt)?.relatedCount?.hits, [0, 2, 1]);
      assert(
        !parseCheckpoint({
          ...receipt,
          text: JSON.stringify({ ...wrapped, relatedCount: { ...related, literal: 'other' } }),
        }),
      );
      assert.equal(related.literal, '合格');
      assert.deepEqual(related.hits, [0, 2, 1]);
      assert.equal(related.cached, 3);
      assert.ok(related.note.includes('历史'));
      assert.ok(related.note.includes('另一词'));
      assert.ok(related.note.includes('不是'));

      // The hint is response-only: neither the note nor the field is persisted.
      const dump = JSON.stringify(storedRows(db));
      assert.equal(dump.includes('relatedCount'), false);
      assert.equal(dump.includes('历史缓存核对'), false);

      // Already-cached wrapped zero rows keep their own cached flag, stats and hint.
      const again = await checkpoint.ptcCheckpoint(
        db,
        's-quote',
        workspace,
        { paths, count: '"合格"' },
        signal,
      );
      assert.equal(again.cached, 3);
      assert.ok(again.items.every((item) => item.ok && countItem(item).cached));
      assert.deepEqual(again.countedLiterals, ['"合格"']);
      assert.deepEqual(again.relatedCount?.hits, [0, 2, 1]);
      assert.equal(again.relatedCount?.cached, 3);

      // Chinese quotes and corner brackets are also recognized as one wrapper layer.
      const cjk = await checkpoint.ptcCheckpoint(db, 's-quote', workspace, { paths, count: '“合格”' }, signal);
      assert.equal(cjk.cached, 0);
      assert.deepEqual(cjk.countedLiterals, ['“合格”']);
      assert.deepEqual(
        cjk.items.map((item) => countItem(item).hits),
        [0, 0, 0],
      );
      assert.equal(cjk.relatedCount?.literal, '合格');
      assert.deepEqual(cjk.relatedCount?.hits, [0, 2, 1]);

      const corner = await checkpoint.ptcCheckpoint(
        db,
        's-quote',
        workspace,
        { paths: ['three.txt'], count: '「合格」' },
        signal,
      );
      assert.equal(corner.cached, 0);
      assert.deepEqual(corner.relatedCount?.hits, [1]);
      assert.equal(corner.relatedCount?.cached, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relatedCount 不误伤：非零、未全缓存、不配对、失败、跨会话/根与内容变化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-087-guard-'));
  const workspace = join(dir, 'workspace');
  const workspace2 = join(dir, 'workspace2');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(workspace2, { recursive: true });
    writeFileSync(join(workspace, 'hit.txt'), 'abc "合格" 合格');
    writeFileSync(join(workspace, 'zero.txt'), 'nothing 合格 合格');
    writeFileSync(join(workspace, 'other.txt'), 'no match');
    writeFileSync(join(workspace, 'iso.txt'), '合格');
    writeFileSync(join(workspace2, 'iso.txt'), '合格');
    const signal = new AbortController().signal;

    await withDb(dbFile, async (db) => {
      const seed = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['hit.txt', 'zero.txt'], count: '合格' },
        signal,
      );
      assert.equal(seed.cached, 0);

      // Non-zero wrapped hits never trigger the hint.
      const nonZero = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['hit.txt', 'zero.txt'], count: '"合格"' },
        signal,
      );
      assert.deepEqual(
        nonZero.items.map((item) => countItem(item).hits),
        [1, 0],
      );
      assert.equal(nonZero.relatedCount, undefined);

      // Unbalanced, empty or plain literals never trigger the hint.
      const unbalanced = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '"合格' },
        signal,
      );
      assert.equal(unbalanced.relatedCount, undefined);
      const empty = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '""' },
        signal,
      );
      assert.equal(empty.relatedCount, undefined);
      const plain = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '没有' },
        signal,
      );
      assert.equal(plain.relatedCount, undefined);
      const plainCached = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '没有' },
        signal,
      );
      assert.equal(plainCached.cached, 1);
      assert.equal(plainCached.relatedCount, undefined);

      // The unwrapped literal must already be cached for every current file.
      const uncachedInner = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '"未缓存"' },
        signal,
      );
      assert.equal(uncachedInner.relatedCount, undefined);
      const partial = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt', 'other.txt'], count: '"合格"' },
        signal,
      );
      assert.equal(partial.succeeded, 2);
      assert.equal(partial.relatedCount, undefined);

      // Any failed item suppresses the hint.
      const failed = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt', 'missing.txt'], count: '"合格"' },
        signal,
      );
      assert.equal(failed.failed, 1);
      assert.equal(failed.relatedCount, undefined);

      // Same session but different session/root must not leak cached counts.
      const seedIso = await checkpoint.ptcCheckpoint(
        db,
        's-iso',
        workspace,
        { paths: ['iso.txt'], count: '合格' },
        signal,
      );
      assert.equal(seedIso.cached, 0);
      const otherSession = await checkpoint.ptcCheckpoint(
        db,
        's-iso-2',
        workspace,
        { paths: ['iso.txt'], count: '"合格"' },
        signal,
      );
      assert.equal(otherSession.relatedCount, undefined);
      const otherRoot = await checkpoint.ptcCheckpoint(
        db,
        's-iso',
        workspace2,
        { paths: ['iso.txt'], count: '"合格"' },
        signal,
      );
      assert.equal(otherRoot.relatedCount, undefined);

      // A changed file has a new sha256, so its old unquoted count is stale.
      writeFileSync(join(workspace, 'zero.txt'), 'changed text');
      const changed = await checkpoint.ptcCheckpoint(
        db,
        's-guard',
        workspace,
        { paths: ['zero.txt'], count: '"合格"' },
        signal,
      );
      assert.equal(changed.succeeded, 1);
      assert.deepEqual(countItem(changed.items[0]!).hits, 0);
      assert.equal(changed.relatedCount, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a repeated PTC batch is shorter on the wire without invalidating its original prefix, raw receipts or version changes', () => {
  const receipt = (id: string, letter = 'a', cached = true) =>
    ({
      role: 'toolResult',
      toolName: 'ptc_checkpoint',
      toolCallId: id,
      details: { status: 'ok' },
      timestamp: 0,
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            items: ['one.txt', 'two.txt'].map((path) => ({
              path,
              hits: 2,
              ok: true,
              sha256: letter.repeat(64),
              cached,
            })),
            countedLiterals: ['x'],
            succeeded: 2,
            failed: 0,
            cached: cached ? 2 : 0,
            elapsedMs: 1,
          }),
        },
      ],
    }) as AgentMessage;
  const first = receipt('first', 'a', false);
  const second = receipt('second');
  const prefix = [first, second];
  const before = JSON.stringify(prefix);
  const packed = compactCheckpointEvidence(prefix);
  assert.equal(packed[0], first);
  assert.notEqual(packed[1], second);
  assert.match(JSON.stringify(packed[1]), /sameFileHashesAsToolCall/);
  assert(JSON.stringify(packed).length < before.length);
  assert.equal(JSON.stringify(prefix), before);
  const more = compactCheckpointEvidence([...prefix, receipt('third')]);
  assert.deepEqual(more.slice(0, 2), packed);
  for (const barrier of [
    receipt('updated', 'b'),
    { role: 'user', content: 'next', timestamp: 1 } as AgentMessage,
    { ...receipt('error'), isError: true } as AgentMessage,
  ]) {
    assert.equal(compactCheckpointEvidence([first, barrier, second])[2], second);
  }
});
