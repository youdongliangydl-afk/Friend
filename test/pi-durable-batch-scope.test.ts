import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ptcCheckpoint } from '../src/pi/ptc-checkpoint';
import {
  installReviewBatch,
  reviewBatchCurrent,
  reviewBatchProgress,
  verifyReviewBatch,
  type ReviewBatchInput,
} from '../src/pi/review-batch';

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-batch-scope-')));
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('owner'),('work')");
  installReviewBatch(db);
  installReviewBatch(db);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const paths = ['first.json', 'second.json'];
  for (const [index, path] of paths.entries())
    writeFileSync(join(root, path), JSON.stringify({ n: index + 1, safe: index + 2, extra: 'red red blue' }));
  const input: ReviewBatchInput = {
    owner: 'owner',
    delegationId: 'delegation',
    taskId: 'task',
    runId: 'run',
    sessionId: 'work',
    authority: 1,
    workspace: root,
    paths,
    allowed: () => true,
    projection: { fields: ['n', 'safe'] },
  };
  const run = (patch?: Partial<ReviewBatchInput>, signal = new AbortController().signal) =>
    verifyReviewBatch(db, { ...input, ...patch }, signal);
  const count = (table: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n);
  return { root, db, input, paths, run, count };
}

test('B02 marker validation rejects an otherwise well-formed stale projection and an older parameter record', async (t) => {
  const { db, run } = fixture(t);
  const original = await run();
  assert.deepEqual(original.totals, { fields: { n: 3, safe: 5 } });
  db.exec(`UPDATE ptc_checkpoints SET result='{"value":{"n":999,"safe":2}}'
    WHERE rowid=(SELECT MIN(rowid) FROM ptc_checkpoints)`);
  const repaired = await run();
  assert.equal(repaired.digest, original.digest);
  assert.equal(repaired.processed, 1);
  assert.deepEqual(repaired.totals, original.totals);
  db.exec("UPDATE ptc_checkpoints SET params='unknown-parser'");
  assert.equal(
    (await run()).processed,
    2,
    'unverified candidate rows cannot satisfy a different parameter key',
  );
});

test('B02 file replaced during the last aggregate check cannot publish an old digest', async (t) => {
  const { db, root, paths, run, count } = fixture(t);
  const current = join(root, paths[0]);
  const replacement = current + '.other';
  writeFileSync(replacement, readFileSync(current));
  let changed = false;
  await assert.rejects(
    run({
      allowed: () => {
        if (!changed && count('pi_review_batch_items') === 2) {
          renameSync(replacement, current);
          changed = true;
        }
        return true;
      },
    }),
  );
  assert.equal(changed, true);
  assert.equal(db.prepare('SELECT digest FROM pi_review_batches').get()?.digest, null);
  assert.equal((await run()).processed, 1);
});

test('B02 legal field and count projections cross parameters, while unbound PTC and review caches stay separate', async (t) => {
  const { db, root, paths, run, input } = fixture(t);
  const plain = () =>
    ptcCheckpoint(db, 'work', root, { paths, fields: ['n', 'safe'] }, new AbortController().signal);
  assert.equal((await plain()).cached, 0);
  const original = await run();
  assert.equal(original.processed, 2);
  assert.ok(reviewBatchCurrent(db, input, original.digest));
  assert.equal((await run({ projection: { fields: ['safe'] } })).reused, 2);
  assert.equal(reviewBatchCurrent(db, input, original.digest), false);
  const group = await run({ projection: { count: ['blue', 'red'] } });
  assert.equal(group.processed, 2);
  assert.deepEqual(group.totals, { counts: [2, 4] });
  const subset = await run({ projection: { count: 'red' } });
  assert.equal(subset.reused, 2);
  assert.deepEqual(subset.totals, { counts: [4] });
  const reorder = await run({ projection: { count: ['red', 'blue'] } });
  assert.equal(reorder.reused, 2);
  assert.deepEqual(reorder.totals, { counts: [4, 2] });
  assert.equal((await plain()).cached, 2);
  assert.equal(
    (await ptcCheckpoint(db, 'work', root, { paths, count: 'red' }, new AbortController().signal)).cached,
    0,
  );
  assert.equal((await run({ parserVersion: 2, projection: { count: 'red' } })).processed, 2);
});

test('B02 no active duplicate, no receipt after cancellation and no reuse under another run or list', async (t) => {
  const { db, input, run, paths } = fixture(t);
  const abort = new AbortController();
  const active = run({}, abort.signal);
  await assert.rejects(run(), /正在核验/);
  abort.abort();
  await assert.rejects(active);
  assert.deepEqual(reviewBatchProgress(db, input), { finished: 0, total: 2 });
  const first = await run();
  assert.equal(reviewBatchCurrent(db, { ...input, paths: paths.slice(1) }, first.digest), false);
  assert.equal(reviewBatchCurrent(db, { ...input, authority: 2 }, first.digest), false);
  assert.equal(reviewBatchCurrent(db, { ...input, runId: 'other' }, first.digest), false);
  assert.equal(reviewBatchCurrent(db, { ...input, allowed: () => false }, first.digest), false);
  await assert.rejects(run({ paths: [paths[0], paths[0]] }));
  await assert.rejects(run({ paths: ['../other'] }));
  await assert.rejects(run({ projection: { fields: ['missing'] } }));
  assert.equal(reviewBatchCurrent(db, input, first.digest), false);
});

for (const id of ['owner', 'work'])
  test('B02 progress is DB-only and forgetting ' + id + ' drops all bound proofs', async (t) => {
    const { db, input, root, run, count } = fixture(t);
    const done = await run();
    const metadata = JSON.stringify(
      ['pi_review_batch_items', 'pi_review_batches'].map((table) =>
        db.prepare('SELECT * FROM ' + table).all(),
      ),
    );
    assert.doesNotMatch(metadata, /first\.json|second\.json|red red blue/);
    assert.ok(!metadata.includes(root));
    rmSync(root, { recursive: true });
    assert.deepEqual(reviewBatchProgress(db, input), { finished: 2, total: 2 });
    assert.equal(reviewBatchCurrent(db, input, done.digest), false);
    db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    for (const table of ['pi_review_batch_items', 'pi_review_batches', 'ptc_checkpoints'])
      assert.equal(count(table), 0);
    assert.equal(reviewBatchProgress(db, input), undefined);
  });

test('B01 a new manual permission displays no progress from a different attempt chain', async (t) => {
  const { db, input, run } = fixture(t);
  const first = await run({ stepId: 'first' });
  assert.deepEqual(reviewBatchProgress(db, { ...input, stepId: 'first' }), { finished: 2, total: 2 });
  assert.equal(reviewBatchProgress(db, { ...input, stepId: 'manual' }), undefined);
  assert.equal(reviewBatchCurrent(db, { ...input, stepId: 'manual' }, first.digest), false);
  const unchanged = await run({ stepId: 'first' });
  assert.equal(unchanged.reused, 2);
  const manual = await run({ stepId: 'manual' });
  assert.equal(manual.reused, 0);
  assert.notEqual(manual.digest, first.digest);
});
