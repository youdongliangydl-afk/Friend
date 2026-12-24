import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MacReceipts, MAX_RECEIPTS } from '../src/pi/mac-receipts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const owner = 'owner-a';
const text = (value: string, pid = 42) => ({ pid, window: 'w-1', element: 'e-1', text: value });
const draft = (body: string) => ({ to: 'alice@example.com', subject: 'Weekly plan', body });

function memory() {
  const db = new DatabaseSync(':memory:');
  return { db, receipts: new MacReceipts(db) };
}

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'mac-replay-'));
  return { dir, file: join(dir, 'receipts.db') };
}

function openFile(file: string, wal = false) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=4000;${wal ? ' PRAGMA journal_mode=WAL;' : ''}`);
  return { db, receipts: new MacReceipts(db) };
}

const rowCount = (db: DatabaseSync, who = owner) =>
  Number(
    (db.prepare('SELECT COUNT(*) AS total FROM mac_receipts WHERE owner=?').get(who) as unknown as {
      total: number;
    }).total,
  );

test('pending and uncertain receipts survive rotation and keep blocking replay', () => {
  const { db, receipts } = memory();
  const pendingId = receipts.begin(owner, 'r-pending', 'mac_insert', text('UNRESOLVED-PENDING'));
  const uncertainId = receipts.begin(owner, 'r-uncertain', 'mac_insert', text('UNRESOLVED-UNCERTAIN'));
  receipts.finish(uncertainId, 'uncertain');
  const savedId = receipts.begin(owner, 'r-saved', 'mac_insert', text('SETTLED-SAVED'));
  receipts.finish(savedId, 'saved');

  for (let i = 0; i < MAX_RECEIPTS + 10; i++) {
    const id = receipts.begin(owner, 'bulk', 'mac_insert', text(`settled line ${i}`));
    receipts.finish(id, 'saved');
  }

  const rows = receipts.list(owner);
  assert.equal(rows.length, MAX_RECEIPTS);
  assert.equal(rowCount(db), MAX_RECEIPTS);
  assert.equal(rows.find((row) => row.id === pendingId)?.status, 'pending');
  assert.equal(rows.find((row) => row.id === uncertainId)?.status, 'uncertain');
  assert.ok(!rows.some((row) => row.id === savedId), 'oldest settled receipt rotates out');

  assert.throws(() => receipts.begin(owner, 'r-retry', 'mac_insert', text('UNRESOLVED-PENDING')), /结果不明/);
  assert.throws(() => receipts.begin(owner, 'r-retry', 'mac_insert', text('UNRESOLVED-UNCERTAIN')), /结果不明/);

  // Only an explicit rejection permits a retry, even at capacity.
  receipts.finish(pendingId, 'rejected');
  const retried = receipts.begin(owner, 'r-retry', 'mac_insert', text('UNRESOLVED-PENDING'));
  assert.match(retried, UUID);
  assert.notEqual(retried, pendingId);
  receipts.finish(retried, 'saved');
  assert.equal(receipts.list(owner).length, MAX_RECEIPTS);
  assert.equal(rowCount(db), MAX_RECEIPTS);
  assert.throws(() => receipts.begin(owner, 'r-again', 'mac_insert', text('UNRESOLVED-PENDING')), /已执行/);
  db.close();
});

test('full unresolved quota refuses new writes atomically and keeps every record', () => {
  const { db, receipts } = memory();
  const ids: string[] = [];
  for (let i = 0; i < MAX_RECEIPTS; i++) {
    const id = receipts.begin(owner, 'fill', 'mac_insert', text(`unresolved ${i}`));
    ids.push(id);
    if (i % 2 === 1) receipts.finish(id, 'uncertain');
  }
  const before = receipts.list(owner);
  assert.equal(before.length, MAX_RECEIPTS);
  assert.equal(rowCount(db), MAX_RECEIPTS);

  assert.throws(
    () => receipts.begin(owner, 'overflow', 'mac_insert', text('must not start')),
    /上限/,
  );
  assert.deepEqual(receipts.list(owner), before, 'refusal must roll back without changing any row');
  assert.equal(rowCount(db), MAX_RECEIPTS);
  assert.throws(() => receipts.begin(owner, 'same', 'mac_insert', text('unresolved 0')), /结果不明/);

  // Releasing one slot by confirmed rejection lets a different write proceed.
  receipts.finish(ids[0], 'rejected');
  const next = receipts.begin(owner, 'overflow', 'mac_insert', text('must not start'));
  assert.match(next, UUID);
  assert.equal(receipts.list(owner).length, MAX_RECEIPTS);
  assert.equal(rowCount(db), MAX_RECEIPTS);
  assert.equal(receipts.list(owner).find((row) => row.id === ids[0]), undefined);

  // Retrying that rejected write at capacity also stays within the bound.
  receipts.finish(next, 'rejected');
  const retried = receipts.begin(owner, 'overflow-2', 'mac_insert', text('must not start'));
  assert.match(retried, UUID);
  receipts.finish(retried, 'saved');
  assert.equal(receipts.list(owner).length, MAX_RECEIPTS);
  assert.equal(rowCount(db), MAX_RECEIPTS);
  db.close();
});

test('multi-user quotas, rotation, replay checks and clear stay isolated', () => {
  const { db, receipts } = memory();
  const other = 'owner-b';
  const sharedText = 'SHARED-CONTENT';

  const aPending = receipts.begin(owner, 'a-pending', 'mac_insert', text(sharedText));
  for (let i = 1; i < MAX_RECEIPTS; i++) {
    const id = receipts.begin(owner, 'a-fill', 'mac_insert', text(`owner-a unresolved ${i}`));
    if (i % 2 === 0) receipts.finish(id, 'uncertain');
  }
  assert.equal(rowCount(db, owner), MAX_RECEIPTS);

  // Another owner can still write the same content and has its own quota.
  const bShared = receipts.begin(other, 'b-shared', 'mac_insert', text(sharedText));
  receipts.finish(bShared, 'saved');
  const bPending = receipts.begin(other, 'b-pending', 'mac_insert', text('OWNER-B-UNRESOLVED'));
  for (let i = 0; i < MAX_RECEIPTS + 15; i++) {
    const id = receipts.begin(other, 'b-bulk', 'mac_insert', text(`owner-b line ${i}`));
    receipts.finish(id, 'saved');
  }
  assert.equal(receipts.list(other).length, MAX_RECEIPTS);
  assert.equal(receipts.list(other).find((row) => row.id === bPending)?.status, 'pending');
  assert.throws(() => receipts.begin(other, 'b-retry', 'mac_insert', text('OWNER-B-UNRESOLVED')), /结果不明/);

  // Owner A stays full and untouched while owner B rotates.
  assert.equal(rowCount(db, owner), MAX_RECEIPTS);
  assert.throws(() => receipts.begin(owner, 'a-overflow', 'mac_insert', text('owner-a extra')), /上限/);

  // Release one slot on owner A, then rotate A; it cannot evict owner B's unresolved receipt.
  receipts.finish(aPending, 'rejected');
  for (let i = 0; i < MAX_RECEIPTS + 5; i++) {
    const id = receipts.begin(owner, 'a-bulk', 'mac_insert', text(`owner-a line ${i}`));
    receipts.finish(id, 'saved');
  }
  assert.equal(rowCount(db, owner), MAX_RECEIPTS);
  assert.equal(rowCount(db, other), MAX_RECEIPTS);
  assert.equal(receipts.list(other).find((row) => row.id === bPending)?.status, 'pending');
  assert.throws(() => receipts.begin(other, 'b-retry', 'mac_insert', text('OWNER-B-UNRESOLVED')), /结果不明/);

  receipts.clear(owner);
  assert.deepEqual(receipts.list(owner), []);
  assert.equal(rowCount(db, owner), 0);
  assert.equal(receipts.list(other).length, MAX_RECEIPTS);
  assert.throws(() => receipts.begin(other, 'b-retry', 'mac_insert', text('OWNER-B-UNRESOLVED')), /结果不明/);
  db.close();
});

test('confirmed receipts are immutable and stale ids cannot overwrite newer attempts', () => {
  const { db, receipts } = memory();
  const saved = receipts.begin(owner, 'r1', 'mac_insert', text('saved-doc'));
  receipts.finish(saved, 'saved');
  assert.throws(() => receipts.finish(saved, 'observed'), /已确认/);
  assert.throws(() => receipts.finish(saved, 'uncertain'), /已确认/);
  assert.throws(() => receipts.finish(saved, 'rejected'), /已确认/);
  receipts.finish(saved, 'saved');
  assert.equal(receipts.list(owner).find((row) => row.id === saved)?.status, 'saved');

  const observed = receipts.begin(owner, 'r2', 'mail_draft', draft('observed mail'));
  receipts.finish(observed, 'observed');
  assert.throws(() => receipts.finish(observed, 'saved'), /已确认/);
  assert.throws(() => receipts.finish(observed, 'uncertain'), /已确认/);
  assert.throws(() => receipts.finish(observed, 'rejected'), /已确认/);
  receipts.finish(observed, 'observed');
  assert.equal(receipts.list(owner).find((row) => row.id === observed)?.status, 'observed');

  // An uncertain outcome may still be confirmed later, in either direction.
  const late = receipts.begin(owner, 'r3', 'mac_insert', text('late confirm'));
  receipts.finish(late, 'uncertain');
  receipts.finish(late, 'saved');
  assert.equal(receipts.list(owner).find((row) => row.id === late)?.status, 'saved');
  assert.throws(() => receipts.finish(late, 'observed'), /已确认/);

  const lateMail = receipts.begin(owner, 'r4', 'mail_draft', draft('late mail'));
  receipts.finish(lateMail, 'uncertain');
  receipts.finish(lateMail, 'observed');
  assert.equal(receipts.list(owner).find((row) => row.id === lateMail)?.status, 'observed');
  assert.throws(() => receipts.finish(lateMail, 'saved'), /已确认/);

  // A rejected receipt can be retried; the old id cannot touch the new attempt.
  const first = receipts.begin(owner, 'r5', 'mac_insert', text('retry me'));
  receipts.finish(first, 'rejected');
  const retried = receipts.begin(owner, 'r6', 'mac_insert', text('retry me'));
  assert.match(retried, UUID);
  assert.throws(() => receipts.finish(first, 'saved'), /未找到/);
  assert.throws(() => receipts.finish(first, 'uncertain'), /未找到/);
  assert.equal(receipts.list(owner).find((row) => row.id === retried)?.status, 'pending');
  receipts.finish(retried, 'rejected');
  assert.throws(() => receipts.finish(retried, 'saved'), /已拒绝/);
  db.close();
});

test('full DB close and reopen preserves pending, uncertain, confirmed and rejected states', () => {
  const { dir, file } = tempDb();
  try {
    let opened = openFile(file);
    const pendingId = opened.receipts.begin(owner, 'r1', 'mac_insert', text('PERSIST-PENDING'));
    const uncertainId = opened.receipts.begin(owner, 'r2', 'mac_insert', text('PERSIST-UNCERTAIN'));
    opened.receipts.finish(uncertainId, 'uncertain');
    const savedId = opened.receipts.begin(owner, 'r3', 'mac_insert', text('PERSIST-SAVED'));
    opened.receipts.finish(savedId, 'saved');
    const observedId = opened.receipts.begin(owner, 'r4', 'mail_draft', draft('PERSIST-OBSERVED'));
    opened.receipts.finish(observedId, 'observed');
    const rejectedId = opened.receipts.begin(owner, 'r5', 'mac_insert', text('RETRY-AFTER-REJECT'));
    opened.receipts.finish(rejectedId, 'rejected');
    opened.db.close();

    opened = openFile(file);
    let rows = opened.receipts.list(owner);
    assert.equal(rows.find((row) => row.id === pendingId)?.status, 'uncertain');
    assert.equal(rows.find((row) => row.id === uncertainId)?.status, 'uncertain');
    assert.equal(rows.find((row) => row.id === savedId)?.status, 'saved');
    assert.equal(rows.find((row) => row.id === observedId)?.status, 'observed');
    assert.equal(rows.find((row) => row.id === rejectedId)?.status, 'rejected');

    assert.throws(() => opened.receipts.begin(owner, 'r6', 'mac_insert', text('PERSIST-PENDING')), /结果不明/);
    assert.throws(() => opened.receipts.begin(owner, 'r7', 'mac_insert', text('PERSIST-UNCERTAIN')), /结果不明/);
    assert.throws(() => opened.receipts.begin(owner, 'r8', 'mac_insert', text('PERSIST-SAVED')), /已执行/);
    assert.throws(() => opened.receipts.begin(owner, 'r9', 'mail_draft', draft('PERSIST-OBSERVED')), /已执行/);

    const retried = opened.receipts.begin(owner, 'r10', 'mac_insert', text('RETRY-AFTER-REJECT'));
    assert.match(retried, UUID);
    assert.notEqual(retried, rejectedId);
    opened.receipts.finish(retried, 'saved');
    opened.db.close();

    opened = openFile(file);
    rows = opened.receipts.list(owner);
    assert.equal(rows.length, 5);
    assert.throws(() => opened.receipts.begin(owner, 'r11', 'mac_insert', text('RETRY-AFTER-REJECT')), /已执行/);
    assert.throws(() => opened.receipts.begin(owner, 'r12', 'mac_insert', text('PERSIST-PENDING')), /结果不明/);
    // A delayed confirmation after restart can still settle an uncertain receipt.
    opened.receipts.finish(pendingId, 'saved');
    assert.throws(() => opened.receipts.begin(owner, 'r13', 'mac_insert', text('PERSIST-PENDING')), /已执行/);
    // Explicit rejection is the only path that re-enables retry for the other one.
    opened.receipts.finish(uncertainId, 'rejected');
    const retriedUncertain = opened.receipts.begin(owner, 'r14', 'mac_insert', text('PERSIST-UNCERTAIN'));
    assert.match(retriedUncertain, UUID);
    opened.receipts.finish(retriedUncertain, 'saved');
    opened.db.close();

    opened = openFile(file);
    assert.throws(() => opened.receipts.begin(owner, 'r15', 'mac_insert', text('PERSIST-UNCERTAIN')), /已执行/);
    assert.equal(rowCount(opened.db), 5);
    opened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation across restarts never drops unresolved receipts', () => {
  const { dir, file } = tempDb();
  try {
    let opened = openFile(file);
    const pendingId = opened.receipts.begin(owner, 'r1', 'mac_insert', text('SURVIVE-PENDING'));
    const uncertainId = opened.receipts.begin(owner, 'r2', 'mac_insert', text('SURVIVE-UNCERTAIN'));
    opened.receipts.finish(uncertainId, 'uncertain');
    opened.db.close();

    opened = openFile(file);
    for (let i = 0; i < MAX_RECEIPTS + 20; i++) {
      const id = opened.receipts.begin(owner, 'bulk', 'mac_insert', text(`restart line ${i}`));
      opened.receipts.finish(id, 'saved');
    }
    let rows = opened.receipts.list(owner);
    assert.equal(rows.length, MAX_RECEIPTS);
    assert.equal(rowCount(opened.db), MAX_RECEIPTS);
    assert.equal(rows.find((row) => row.id === pendingId)?.status, 'uncertain');
    assert.equal(rows.find((row) => row.id === uncertainId)?.status, 'uncertain');
    assert.throws(() => opened.receipts.begin(owner, 'r3', 'mac_insert', text('SURVIVE-PENDING')), /结果不明/);
    assert.throws(() => opened.receipts.begin(owner, 'r4', 'mac_insert', text('SURVIVE-UNCERTAIN')), /结果不明/);
    opened.db.close();

    opened = openFile(file);
    rows = opened.receipts.list(owner);
    assert.equal(rows.find((row) => row.id === pendingId)?.status, 'uncertain');
    assert.equal(rows.find((row) => row.id === uncertainId)?.status, 'uncertain');
    opened.receipts.finish(pendingId, 'rejected');
    const retry = opened.receipts.begin(owner, 'r5', 'mac_insert', text('SURVIVE-PENDING'));
    assert.match(retry, UUID);
    opened.db.close(); // leave retry pending across restart

    opened = openFile(file);
    rows = opened.receipts.list(owner);
    assert.equal(rows.find((row) => row.id === retry)?.status, 'uncertain');
    assert.equal(rowCount(opened.db), MAX_RECEIPTS);
    assert.throws(() => opened.receipts.begin(owner, 'r6', 'mac_insert', text('SURVIVE-PENDING')), /结果不明/);
    assert.throws(() => opened.receipts.begin(owner, 'r7', 'mac_insert', text('SURVIVE-UNCERTAIN')), /结果不明/);
    opened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only hashes reach the database and errors never expose content', () => {
  const { dir, file } = tempDb();
  const markers = [
    'SECRET-DOC-TEXT-7f3a',
    'SECRET-FILE-PATH-5c2d',
    'SECRET-RECIPIENT@example.com',
    'SECRET-SUBJECT-9b1c',
    'SECRET-BODY-2d4e',
  ];
  const assertClean = (value: string | Buffer) => {
    for (const marker of markers) {
      if (typeof value === 'string') assert.ok(!value.includes(marker), `leaked ${marker}`);
      else assert.ok(!value.includes(Buffer.from(marker)), `leaked ${marker}`);
    }
  };
  try {
    let opened = openFile(file);
    const inserted = opened.receipts.begin(owner, 'r1', 'mac_insert', {
      pid: 42,
      window: 'w-1',
      element: 'e-1',
      text: markers[0],
      targetId: markers[1],
    });
    opened.receipts.finish(inserted, 'saved');
    const mailed = opened.receipts.begin(owner, 'r2', 'mail_draft', {
      to: markers[2],
      subject: markers[3],
      body: markers[4],
    });
    opened.receipts.finish(mailed, 'observed');
    assertClean(JSON.stringify(opened.receipts.list(owner)));
    assertClean(JSON.stringify(opened.db.prepare('SELECT * FROM mac_receipts').all()));
    try {
      opened.receipts.begin(owner, 'r3', 'mac_insert', {
        pid: 42,
        window: 'w-2',
        element: 'e-2',
        text: markers[0],
        targetId: markers[1],
      });
      assert.fail('replay should be blocked');
    } catch (error) {
      assert.match((error as Error).message, /已执行/);
      assertClean((error as Error).message);
    }
    opened.db.close();
    assertClean(readFileSync(file));

    opened = openFile(file);
    for (let i = 0; i < MAX_RECEIPTS + 5; i++) {
      const id = opened.receipts.begin(owner, 'bulk', 'mac_insert', text(`private rotation ${i}`));
      opened.receipts.finish(id, 'saved');
    }
    assertClean(JSON.stringify(opened.receipts.list(owner)));
    opened.db.close();
    assertClean(readFileSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two connections cannot begin the same write twice or overwrite a confirmed result', () => {
  const { dir, file } = tempDb();
  try {
    const a = openFile(file, true);
    const b = openFile(file);
    const pending = a.receipts.begin(owner, 'r1', 'mac_insert', text('CONCURRENT'));
    assert.match(pending, UUID);
    assert.throws(() => b.receipts.begin(owner, 'r2', 'mac_insert', text('CONCURRENT')), /结果不明/);
    assert.equal(a.receipts.list(owner).length, 1);

    a.receipts.finish(pending, 'saved');
    assert.throws(() => b.receipts.finish(pending, 'observed'), /已确认/);
    assert.throws(() => b.receipts.finish(pending, 'rejected'), /已确认/);
    assert.equal(b.receipts.list(owner).find((row) => row.id === pending)?.status, 'saved');
    assert.throws(() => b.receipts.begin(owner, 'r3', 'mac_insert', text('CONCURRENT')), /已执行/);

    const race = a.receipts.begin(owner, 'r4', 'mac_insert', text('RACE'));
    assert.throws(() => b.receipts.begin(owner, 'r5', 'mac_insert', text('RACE')), /结果不明/);
    a.receipts.finish(race, 'saved');
    assert.throws(() => b.receipts.finish(race, 'rejected'), /已确认/);
    assert.equal(a.receipts.list(owner).find((row) => row.id === race)?.status, 'saved');

    // Opening another instance while a write is in flight treats it as uncertain
    // (conservative), so it keeps blocking until the owner confirms the result.
    const during = a.receipts.begin(owner, 'r6', 'mac_insert', text('OPEN-DURING'));
    const c = openFile(file);
    assert.equal(a.receipts.list(owner).find((row) => row.id === during)?.status, 'uncertain');
    assert.throws(() => b.receipts.begin(owner, 'r7', 'mac_insert', text('OPEN-DURING')), /结果不明/);
    a.receipts.finish(during, 'saved');
    assert.throws(() => b.receipts.begin(owner, 'r8', 'mac_insert', text('OPEN-DURING')), /已执行/);

    c.db.close();
    b.db.close();
    a.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replay matrix across requests, windows, targets and write kinds', () => {
  const { db, receipts } = memory();
  const docArgs = { pid: 42, window: 'w-1', element: 'e-1', targetId: 'doc-1', text: 'matrix text' };
  const first = receipts.begin(owner, 'req-1', 'mac_insert', docArgs);
  // Same request blocks even when window and element tokens change.
  assert.throws(
    () => receipts.begin(owner, 'req-1', 'mac_insert', { ...docArgs, window: 'w-9', element: 'e-9' }),
    /相同写入/,
  );
  // Another request blocks while pending, regardless of pid/window/element changes.
  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', { ...docArgs, pid: 99, window: 'w-9', element: 'e-9' }),
    /结果不明/,
  );
  // A different stable target is a different write.
  const otherDoc = receipts.begin(owner, 'req-2', 'mac_insert', { ...docArgs, targetId: 'doc-2' });
  assert.match(otherDoc, UUID);
  receipts.finish(otherDoc, 'saved');

  // mail_draft identity ignores nothing user-visible: recipient/subject/body all matter.
  const mail = receipts.begin(owner, 'req-1', 'mail_draft', draft('matrix mail'));
  assert.match(mail, UUID);
  assert.throws(() => receipts.begin(owner, 'req-1', 'mail_draft', draft('matrix mail')), /相同写入/);
  assert.throws(() => receipts.begin(owner, 'req-2', 'mail_draft', draft('matrix mail')), /结果不明/);
  assert.match(receipts.begin(owner, 'req-2', 'mail_draft', draft('matrix mail 2')), UUID);
  assert.match(
    receipts.begin(owner, 'req-2', 'mail_draft', { ...draft('matrix mail'), subject: 'Other subject' }),
    UUID,
  );

  receipts.finish(first, 'rejected');
  // Same request may retry only after a confirmed rejection.
  const sameRequestRetry = receipts.begin(owner, 'req-1', 'mac_insert', docArgs);
  assert.match(sameRequestRetry, UUID);
  assert.notEqual(sameRequestRetry, first);
  receipts.finish(sameRequestRetry, 'saved');
  assert.throws(() => receipts.begin(owner, 'req-3', 'mac_insert', docArgs), /已执行/);
  db.close();
});
