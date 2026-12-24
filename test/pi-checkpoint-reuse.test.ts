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

function countManyItem(item: Item): Extract<Item, { ok: true; counts: number[] }> {
  if (!item.ok || !('counts' in item)) {
    throw new Error(`预期批量计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

function countItem(item: Item): Extract<Item, { ok: true; hits: number }> {
  if (!item.ok || !('hits' in item)) {
    throw new Error(`预期单项计数成功：${item.path} ${item.ok ? '' : item.error}`);
  }
  return item;
}

function countLiteralKey(text: string): string {
  return createHash('sha256')
    .update('ptc-count-literal\0' + text, 'utf8')
    .digest('hex');
}

test('多字面量缓存支持跨顺序重排、子集与单项数组互通并保持回包形状', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-reuse-order-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'foo bar foo baz');
    writeFileSync(join(workspace, 'b.txt'), 'bar bar bar');
    const signal = new AbortController().signal;
    const paths = ['a.txt', 'b.txt'];

    const cold = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: ['foo', 'bar'] }, signal),
    );
    assert.equal(cold.cached, 0);
    assert.deepEqual(countManyItem(cold.items[0]!).counts, [2, 1]);
    assert.deepEqual(countManyItem(cold.items[1]!).counts, [0, 3]);

    // Restart with a fresh connection: reordered literals reuse canonical cache and restore order.
    const reordered = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: ['bar', 'foo'] }, signal),
    );
    assert.equal(reordered.cached, 2);
    assert.deepEqual(countManyItem(reordered.items[0]!).counts, [1, 2]);
    assert.deepEqual(countManyItem(reordered.items[1]!).counts, [3, 0]);
    assert.equal('hits' in countManyItem(reordered.items[0]!), false);

    // Array subset and single string both reuse rows cached by the larger array.
    const subset = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: ['bar'] }, signal),
    );
    assert.equal(subset.cached, 2);
    assert.deepEqual(countManyItem(subset.items[0]!).counts, [1]);
    assert.deepEqual(countManyItem(subset.items[1]!).counts, [3]);
    assert.equal('hits' in countManyItem(subset.items[0]!), false);

    const single = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: 'foo' }, signal),
    );
    assert.equal(single.cached, 2);
    assert.equal(countItem(single.items[0]!).hits, 2);
    assert.equal(countItem(single.items[1]!).hits, 0);
    assert.equal('counts' in countItem(single.items[0]!), false);

    // Single string cache is reused by arrays, including literals not seen in a batch.
    const singleBaz = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: 'baz' }, signal),
    );
    assert.equal(singleBaz.cached, 0);
    assert.equal(countItem(singleBaz.items[0]!).hits, 1);
    const mixed = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-r',
        workspace,
        { paths, count: ['baz', 'foo', 'bar'] },
        signal,
      ),
    );
    assert.equal(mixed.cached, 2);
    assert.deepEqual(countManyItem(mixed.items[0]!).counts, [1, 2, 1]);
    assert.deepEqual(countManyItem(mixed.items[1]!).counts, [0, 0, 3]);

    // Partial union: cached literals plus a new literal recompute once, in input order.
    const partial = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: ['qux', 'bar'] }, signal),
    );
    assert.equal(partial.cached, 0);
    assert.deepEqual(countManyItem(partial.items[0]!).counts, [0, 1]);
    assert.deepEqual(countManyItem(partial.items[1]!).counts, [0, 3]);
    const partialReordered = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-r', workspace, { paths, count: ['bar', 'qux'] }, signal),
    );
    assert.equal(partialReordered.cached, 2);
    assert.deepEqual(countManyItem(partialReordered.items[0]!).counts, [1, 0]);
    assert.deepEqual(countManyItem(partialReordered.items[1]!).counts, [3, 0]);

    // Duplicate literals are still rejected after reuse changes.
    await withDb(dbFile, async (db) => {
      await assert.rejects(() =>
        checkpoint.ptcCheckpoint(
          db,
          'session-r',
          workspace,
          { paths, count: ['foo', 'foo'] },
          signal,
        ),
      );
      const dump = JSON.stringify(
        db.prepare('SELECT result FROM ptc_checkpoints ORDER BY path, params').all(),
      );
      for (const leak of ['foo', 'bar', 'baz', 'qux']) {
        assert.equal(dump.includes(leak), false, 'SQLite 不应保存查询字面量: ' + leak);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复用不跨会话、根目录、参数模式，并对损坏缓存和候选数量设限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-reuse-scope-'));
  const workspace = join(dir, 'workspace');
  const otherWorkspace = join(dir, 'other-workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(otherWorkspace, { recursive: true });
    writeFileSync(join(workspace, 'data.txt'), 'foo foo bar');
    writeFileSync(join(otherWorkspace, 'data.txt'), 'foo foo bar');
    writeFileSync(join(workspace, 'obj.json'), '{"foo":1}');
    const signal = new AbortController().signal;
    const paths = ['data.txt'];

    await withDb(dbFile, async (db) => {
      const first = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        workspace,
        { paths, count: ['foo'] },
        signal,
      );
      assert.equal(first.cached, 0);
      assert.deepEqual(countManyItem(first.items[0]!).counts, [2]);

      const same = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        workspace,
        { paths, count: ['foo'] },
        signal,
      );
      assert.equal(same.cached, 1);

      const otherSession = await checkpoint.ptcCheckpoint(
        db,
        'session-t',
        workspace,
        { paths, count: ['foo'] },
        signal,
      );
      assert.equal(otherSession.cached, 0);

      const otherRoot = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        otherWorkspace,
        { paths, count: ['foo'] },
        signal,
      );
      assert.equal(otherRoot.cached, 0);

      // A cached fields result must not be reused as a count result for the same file.
      const fields = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        workspace,
        { paths: ['obj.json'], fields: ['foo'] },
        signal,
      );
      assert.equal(fields.cached, 0);
      const countOnJson = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        workspace,
        { paths: ['obj.json'], count: 'foo' },
        signal,
      );
      assert.equal(countOnJson.cached, 0);
      assert.equal(countItem(countOnJson.items[0]!).hits, 1);

      // Different literal sets never share unrelated counts.
      const otherLiteral = await checkpoint.ptcCheckpoint(
        db,
        'session-s',
        workspace,
        { paths, count: ['bar'] },
        signal,
      );
      assert.equal(otherLiteral.cached, 0);
      assert.deepEqual(countManyItem(otherLiteral.items[0]!).counts, [1]);
    });

    // Corrupt literal entry for a subset must be ignored and recomputed.
    const barKey = countLiteralKey('bar');
    await withDb(dbFile, async (db) => {
      await checkpoint.ptcCheckpoint(
        db,
        'session-corrupt',
        workspace,
        { paths, count: ['foo', 'bar'] },
        signal,
      );
      db.prepare(
        "UPDATE ptc_checkpoints SET result = ? WHERE sid = 'session-corrupt' AND path = 'data.txt'",
      ).run(JSON.stringify({ k: 'count_literals_v1', counts: [2, 1], lits: { [barKey]: -1 } }));
    });
    const repaired = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-corrupt', workspace, { paths, count: ['bar'] }, signal),
    );
    assert.equal(repaired.cached, 0);
    assert.deepEqual(countManyItem(repaired.items[0]!).counts, [1]);

    // Even the exact parameter set must reject the damaged lits map and recompute.
    const exactRepaired = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-corrupt',
        workspace,
        { paths, count: ['foo', 'bar'] },
        signal,
      ),
    );
    assert.equal(exactRepaired.cached, 0);
    assert.deepEqual(countManyItem(exactRepaired.items[0]!).counts, [2, 1]);

    // Candidate lookup is bounded: a matching literal buried below 40 newer rows is not found,
    // while the identical literal in the newest row for another file is reused.
    const targetKey = countLiteralKey('target');
    const targetResult = JSON.stringify({
      k: 'count_literals_v1',
      counts: [1],
      lits: { [targetKey]: 1 },
    });
    await withDb(dbFile, async (db) => {
      const root = new WorkspaceFiles(workspace).root;
      const statement = db.prepare(
        'INSERT INTO ptc_checkpoints(sid, root, params, path, sha256, result, updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const sha = (text: string) =>
        createHash('sha256').update(text, 'utf8').digest('hex');
      const emptyResult = JSON.stringify({ k: 'count_literals_v1', counts: [0], lits: {} });
      writeFileSync(join(workspace, 'old.txt'), 'target');
      writeFileSync(join(workspace, 'new.txt'), 'target');
      statement.run('session-bound', root, 'params-old', 'old.txt', sha('target'), targetResult, 1);
      statement.run('session-bound', root, 'params-old', 'new.txt', sha('target'), targetResult, 1);
      for (let i = 0; i < 40; i++) {
        statement.run(
          'session-bound',
          root,
          `params-new-${i}`,
          'old.txt',
          sha('target'),
          emptyResult,
          100 + i,
        );
        statement.run(
          'session-bound',
          root,
          `params-new-${i}`,
          'new.txt',
          sha('target'),
          emptyResult,
          100 + i,
        );
      }
      // old.txt only has its matching literal below the bounded candidate window, while
      // new.txt has an identical valid entry as the newest row.
      statement.run(
        'session-bound',
        root,
        'params-newest',
        'old.txt',
        sha('target'),
        emptyResult,
        999,
      );
      statement.run(
        'session-bound',
        root,
        'params-newest',
        'new.txt',
        sha('target'),
        targetResult,
        999,
      );
    });
    const bounded = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-bound',
        workspace,
        { paths: ['old.txt', 'new.txt'], count: ['target'] },
        signal,
      ),
    );
    assert.equal(countManyItem(bounded.items[0]!).cached, false);
    assert.deepEqual(countManyItem(bounded.items[0]!).counts, [1]);
    assert.equal(countManyItem(bounded.items[1]!).cached, true);
    assert.deepEqual(countManyItem(bounded.items[1]!).counts, [1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重启后子集复用、修改后失效并按 sha 重算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-reuse-restart-'));
  const workspace = join(dir, 'workspace');
  const dbFile = join(dir, 'checkpoint.sqlite');
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'f.txt'), 'foo foo bar baz');
    writeFileSync(join(workspace, 'g.txt'), 'foo bar');
    const signal = new AbortController().signal;
    const paths = ['f.txt', 'g.txt'];

    const cold = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-restart',
        workspace,
        { paths, count: ['foo', 'bar', 'baz'] },
        signal,
      ),
    );
    assert.equal(cold.cached, 0);
    assert.deepEqual(countManyItem(cold.items[0]!).counts, [2, 1, 1]);

    // Reopen: subset in a new order is served from the batch row.
    const warm = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-restart',
        workspace,
        { paths, count: ['baz', 'foo'] },
        signal,
      ),
    );
    assert.equal(warm.cached, 2);
    assert.deepEqual(countManyItem(warm.items[0]!).counts, [1, 2]);
    assert.deepEqual(countManyItem(warm.items[1]!).counts, [0, 1]);

    // Modify f.txt only: f.txt recomputes, g.txt stays cached across reopen.
    writeFileSync(join(workspace, 'f.txt'), 'foo baz baz baz');
    const modified = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-restart',
        workspace,
        { paths, count: ['baz', 'foo'] },
        signal,
      ),
    );
    assert.equal(modified.cached, 1);
    assert.equal(countManyItem(modified.items[0]!).cached, false);
    assert.deepEqual(countManyItem(modified.items[0]!).counts, [3, 1]);
    assert.equal(countManyItem(modified.items[1]!).cached, true);
    assert.deepEqual(countManyItem(modified.items[1]!).counts, [0, 1]);

    // A literal cached only before the modification must also invalidate by sha.
    const stale = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-restart', workspace, { paths: ['f.txt'], count: ['bar'] }, signal),
    );
    assert.equal(stale.cached, 0);
    assert.deepEqual(countManyItem(stale.items[0]!).counts, [0]);

    // Reopen again after recomputation: the new sha is cached and reused.
    const fresh = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(db, 'session-restart', workspace, { paths: ['f.txt'], count: ['bar'] }, signal),
    );
    assert.equal(fresh.cached, 1);
    assert.deepEqual(countManyItem(fresh.items[0]!).counts, [0]);

    // Partial reuse after modification merges cached literals with newly counted ones.
    const partial = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-restart',
        workspace,
        { paths: ['f.txt'], count: ['foo', 'qux'] },
        signal,
      ),
    );
    assert.equal(partial.cached, 0);
    assert.deepEqual(countManyItem(partial.items[0]!).counts, [1, 0]);
    const partialAgain = await withDb(dbFile, (db) =>
      checkpoint.ptcCheckpoint(
        db,
        'session-restart',
        workspace,
        { paths: ['f.txt'], count: ['qux', 'foo'] },
        signal,
      ),
    );
    assert.equal(partialAgain.cached, 1);
    assert.deepEqual(countManyItem(partialAgain.items[0]!).counts, [0, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('统计回显实际原词。JSON 字符串不能被悄悄当成数组，缓存按原词核对', async t => {
  const root=mkdtempSync(join(tmpdir(),'ptc-native-count-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'month.txt'),'合格 合格 待核对');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const run=(count:string|string[])=>checkpoint.ptcCheckpoint(db,'chat',root,
    {paths:['month.txt'],count},new AbortController().signal);
  const full=await run(['待核对','合格']);
  assert.deepEqual(full.countedLiterals,['待核对','合格']);
  assert.deepEqual(countManyItem(full.items[0]!).counts,[1,2]);
  const quoted=await run('["合格"]');
  assert.deepEqual(quoted.countedLiterals,['["合格"]']);
  assert.equal(countItem(quoted.items[0]!).hits,0);
  const subset=await run('合格');
  assert.deepEqual(subset.countedLiterals,['合格']);
  assert.equal(subset.cached,1);
  assert.equal(countItem(subset.items[0]!).hits,2);
});
