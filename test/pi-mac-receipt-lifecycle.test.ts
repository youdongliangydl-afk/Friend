import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MacReceipts } from '../src/pi/mac-receipts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const owner = 'owner-lifecycle';
const doc = (value: string, targetId = 'doc-lifecycle', pid = 42) => ({
  pid,
  window: 'w-1',
  element: 'e-1',
  text: value,
  targetId,
});
const draft = (body: string) => ({ to: 'alice@example.com', subject: 'Weekly plan', body });

function memory() {
  const db = new DatabaseSync(':memory:');
  return { db, receipts: new MacReceipts(db) };
}

function openFile(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=4000');
  return { db, receipts: new MacReceipts(db) };
}

const rowCount = (db: DatabaseSync, who = owner) =>
  Number(
    (db.prepare('SELECT COUNT(*) AS total FROM mac_receipts WHERE owner=?').get(who) as unknown as {
      total: number;
    }).total,
  );

test('uncertain write blocks the same target and content across requests until rejected', () => {
  const { db, receipts } = memory();
  const first = receipts.begin(owner, 'req-1', 'mac_insert', doc('LIFECYCLE-UNCERTAIN'));
  assert.match(first, UUID);
  receipts.finish(first, 'uncertain');
  const before = receipts.list(owner);

  // Same target/content from another request stays blocked while the outcome is unresolved.
  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', doc('LIFECYCLE-UNCERTAIN')),
    /结果不明/,
  );
  // Re-inspection tokens (pid/window/element) changing does not open a new write opportunity.
  assert.throws(
    () =>
      receipts.begin(owner, 'req-2', 'mac_insert', {
        ...doc('LIFECYCLE-UNCERTAIN'),
        pid: 77,
        window: 'w-9',
        element: 'e-9',
      }),
    /结果不明/,
  );
  // The original request is still remembered too.
  assert.throws(
    () => receipts.begin(owner, 'req-1', 'mac_insert', doc('LIFECYCLE-UNCERTAIN')),
    /相同写入/,
  );
  assert.deepEqual(receipts.list(owner), before, 'blocked attempts must not add or alter rows');

  // Clearly new targets, content or write kinds are unaffected.
  const otherDoc = receipts.begin(owner, 'req-2', 'mac_insert', doc('LIFECYCLE-UNCERTAIN', 'doc-other'));
  receipts.finish(otherDoc, 'saved');
  const otherText = receipts.begin(owner, 'req-2', 'mac_insert', doc('LIFECYCLE-OTHER-TEXT'));
  receipts.finish(otherText, 'saved');
  const mail = receipts.begin(owner, 'req-2', 'mail_draft', draft('LIFECYCLE-UNCERTAIN'));
  assert.match(mail, UUID);
  receipts.finish(mail, 'observed');

  // None of those settled writes loosen the unresolved one.
  assert.throws(
    () => receipts.begin(owner, 'req-3', 'mac_insert', doc('LIFECYCLE-UNCERTAIN')),
    /结果不明/,
  );

  // Explicit rejection is the only state that permits the retry.
  receipts.finish(first, 'rejected');
  const retried = receipts.begin(owner, 'req-3', 'mac_insert', doc('LIFECYCLE-UNCERTAIN'));
  assert.match(retried, UUID);
  assert.notEqual(retried, first);
  receipts.finish(retried, 'saved');

  // A successfully completed new task is durable for every later request.
  assert.throws(
    () => receipts.begin(owner, 'req-4', 'mac_insert', doc('LIFECYCLE-UNCERTAIN')),
    /已执行/,
  );
  assert.throws(
    () => receipts.begin(owner, 'req-4', 'mac_insert', doc('LIFECYCLE-UNCERTAIN', 'doc-lifecycle', 88)),
    /已执行/,
  );
  assert.throws(
    () => receipts.begin(owner, 'req-4', 'mail_draft', draft('LIFECYCLE-UNCERTAIN')),
    /已执行/,
  );
  assert.equal(receipts.list(owner).find((row) => row.id === retried)?.status, 'saved');
  db.close();
});

test('pid fallback target stays deduplicated across requests when no stable targetId exists', () => {
  const { db, receipts } = memory();
  const legacy = { pid: 42, window: 'w-1', element: 'e-1', text: 'NO-DOC-ID' };
  const first = receipts.begin(owner, 'req-1', 'mac_insert', legacy);
  receipts.finish(first, 'uncertain');
  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', { ...legacy, window: 'w-9', element: 'e-9' }),
    /结果不明/,
  );
  // Without a document identity a different pid is treated as a different target.
  const otherPid = receipts.begin(owner, 'req-2', 'mac_insert', { ...legacy, pid: 43 });
  receipts.finish(otherPid, 'saved');
  assert.throws(
    () => receipts.begin(owner, 'req-3', 'mac_insert', legacy),
    /结果不明/,
  );
  receipts.finish(first, 'rejected');
  const retried = receipts.begin(owner, 'req-3', 'mac_insert', legacy);
  assert.match(retried, UUID);
  receipts.finish(retried, 'saved');
  assert.throws(
    () => receipts.begin(owner, 'req-4', 'mac_insert', { ...legacy, window: 'w-5', element: 'e-5' }),
    /已执行/,
  );
  db.close();
});

test('ambiguous writes survive restart and keep blocking replay across requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-lifecycle-'));
  const file = join(dir, 'receipts.db');
  try {
    let opened = openFile(file);
    const uncertainId = opened.receipts.begin(
      owner,
      'req-1',
      'mac_insert',
      doc('RESTART-CONTENT', 'doc-persist'),
    );
    opened.receipts.finish(uncertainId, 'uncertain');
    // Left pending to simulate shutdown while the write was in flight.
    const pendingId = opened.receipts.begin(
      owner,
      'req-1',
      'mac_insert',
      doc('RESTART-PENDING', 'doc-pending'),
    );
    assert.match(pendingId, UUID);
    const mailId = opened.receipts.begin(owner, 'req-1', 'mail_draft', draft('RESTART-MAIL'));
    opened.receipts.finish(mailId, 'uncertain');
    opened.db.close();

    opened = openFile(file);
    let rows = opened.receipts.list(owner);
    assert.equal(rows.length, 3);
    assert.equal(rows.find((row) => row.id === uncertainId)?.status, 'uncertain');
    assert.ok(rows.every((row) => row.status !== 'pending'), 'no receipt stays pending after restart');
    assert.equal(rows.filter((row) => row.status === 'uncertain').length, 3);

    // New requests cannot repeat the unresolved writes.
    assert.throws(
      () =>
        opened.receipts.begin(
          owner,
          'req-2',
          'mac_insert',
          doc('RESTART-CONTENT', 'doc-persist'),
        ),
      /结果不明/,
    );
    assert.throws(
      () =>
        opened.receipts.begin(owner, 'req-2', 'mac_insert', doc('RESTART-PENDING', 'doc-pending')),
      /结果不明/,
    );
    assert.throws(
      () => opened.receipts.begin(owner, 'req-2', 'mail_draft', draft('RESTART-MAIL')),
      /结果不明/,
    );

    // Clearly new writes still succeed after restart.
    const newDoc = opened.receipts.begin(
      owner,
      'req-2',
      'mac_insert',
      doc('RESTART-CONTENT', 'doc-new'),
    );
    opened.receipts.finish(newDoc, 'saved');
    const newText = opened.receipts.begin(
      owner,
      'req-2',
      'mac_insert',
      doc('RESTART-NEW-TEXT', 'doc-persist'),
    );
    opened.receipts.finish(newText, 'saved');
    const newMail = opened.receipts.begin(owner, 'req-2', 'mail_draft', draft('RESTART-MAIL-2'));
    opened.receipts.finish(newMail, 'observed');
    assert.equal(rowCount(opened.db), 6);

    // Rejection releases one unresolved write; the retry stays unresolved across restart.
    assert.equal(rows.find((row) => row.id === pendingId)?.status, 'uncertain');
    opened.receipts.finish(pendingId, 'rejected');
    const retried = opened.receipts.begin(
      owner,
      'req-2',
      'mac_insert',
      doc('RESTART-PENDING', 'doc-pending'),
    );
    assert.match(retried, UUID);
    opened.db.close();

    opened = openFile(file);
    rows = opened.receipts.list(owner);
    assert.equal(rows.find((row) => row.id === retried)?.status, 'uncertain');
    assert.throws(
      () =>
        opened.receipts.begin(owner, 'req-3', 'mac_insert', doc('RESTART-PENDING', 'doc-pending')),
      /结果不明/,
    );
    opened.receipts.finish(retried, 'rejected');
    const retriedAgain = opened.receipts.begin(
      owner,
      'req-3',
      'mac_insert',
      doc('RESTART-PENDING', 'doc-pending'),
    );
    assert.match(retriedAgain, UUID);
    assert.notEqual(retriedAgain, retried);
    opened.receipts.finish(retriedAgain, 'saved');
    opened.db.close();

    opened = openFile(file);
    assert.equal(rowCount(opened.db), 6);
    // The original ambiguous write was never rejected, so it still blocks its content.
    assert.throws(
      () =>
        opened.receipts.begin(
          owner,
          'req-4',
          'mac_insert',
          doc('RESTART-CONTENT', 'doc-persist'),
        ),
      /结果不明/,
    );
    // Retried and newly completed writes block as already executed.
    assert.throws(
      () =>
        opened.receipts.begin(owner, 'req-4', 'mac_insert', doc('RESTART-PENDING', 'doc-pending')),
      /已执行/,
    );
    assert.throws(
      () =>
        opened.receipts.begin(owner, 'req-4', 'mac_insert', doc('RESTART-CONTENT', 'doc-new')),
      /已执行/,
    );
    assert.throws(
      () => opened.receipts.begin(owner, 'req-4', 'mail_draft', draft('RESTART-MAIL-2')),
      /已执行/,
    );
    opened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('late confirmations settle ambiguous writes but cannot reopen or downgrade them', () => {
  const { db, receipts } = memory();
  const id = receipts.begin(owner, 'req-1', 'mac_insert', doc('LATE-CONFIRM', 'doc-late'));
  receipts.finish(id, 'uncertain');
  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', doc('LATE-CONFIRM', 'doc-late')),
    /结果不明/,
  );

  // A delayed confirmation turns the receipt into a confirmed one.
  receipts.finish(id, 'saved');
  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', doc('LATE-CONFIRM', 'doc-late')),
    /已执行/,
  );
  // Confirmed receipts never downgrade and never reopen retry.
  assert.throws(() => receipts.finish(id, 'uncertain'), /已确认/);
  assert.throws(() => receipts.finish(id, 'observed'), /已确认/);
  assert.throws(() => receipts.finish(id, 'rejected'), /已确认/);

  // An explicitly rejected write may be retried by another request; stale ids stay dead.
  const rejected = receipts.begin(owner, 'req-2', 'mac_insert', doc('RETRY-LATE', 'doc-late'));
  receipts.finish(rejected, 'rejected');
  assert.throws(() => receipts.finish(rejected, 'saved'), /已拒绝/);
  const retry = receipts.begin(owner, 'req-3', 'mac_insert', doc('RETRY-LATE', 'doc-late'));
  assert.match(retry, UUID);
  assert.notEqual(retry, rejected);
  assert.throws(() => receipts.finish(rejected, 'saved'), /未找到/);
  receipts.finish(retry, 'observed');
  assert.throws(() => receipts.finish(retry, 'saved'), /已确认/);
  assert.throws(
    () => receipts.begin(owner, 'req-4', 'mac_insert', doc('RETRY-LATE', 'doc-late')),
    /已执行/,
  );
  db.close();
});

test('ambiguous mail drafts deduplicate recipients subject and body across requests', () => {
  const { db, receipts } = memory();
  const base = draft('MAIL-LIFECYCLE-BODY');
  const first = receipts.begin(owner, 'req-1', 'mail_draft', base);
  receipts.finish(first, 'uncertain');

  assert.throws(() => receipts.begin(owner, 'req-2', 'mail_draft', base), /结果不明/);
  assert.throws(() => receipts.begin(owner, 'req-1', 'mail_draft', base), /相同写入/);

  // Every user-visible field is part of the identity: any change is a new draft.
  const variants = [
    { ...base, to: 'bob@example.com' },
    { ...base, subject: 'Other subject' },
    { ...base, body: 'Other body' },
  ];
  for (const variant of variants) {
    const id = receipts.begin(owner, 'req-2', 'mail_draft', variant);
    assert.match(id, UUID);
    receipts.finish(id, 'observed');
    assert.throws(() => receipts.begin(owner, 'req-3', 'mail_draft', variant), /已执行/);
  }
  // The ambiguous base draft is still unresolved.
  assert.throws(() => receipts.begin(owner, 'req-3', 'mail_draft', base), /结果不明/);

  // Confirming rejection allows a fresh request to complete the same draft once.
  receipts.finish(first, 'rejected');
  const retried = receipts.begin(owner, 'req-4', 'mail_draft', base);
  assert.match(retried, UUID);
  receipts.finish(retried, 'observed');
  assert.throws(() => receipts.begin(owner, 'req-5', 'mail_draft', base), /已执行/);
  db.close();
});

test('explicit owner reset allows a clearly new task to write the same content again', () => {
  const { db, receipts } = memory();
  const other = 'owner-other';
  const saved = receipts.begin(owner, 'req-1', 'mac_insert', doc('RESET-CONTENT', 'doc-reset'));
  receipts.finish(saved, 'saved');
  const mail = receipts.begin(owner, 'req-1', 'mail_draft', draft('RESET-MAIL'));
  receipts.finish(mail, 'observed');
  const otherSaved = receipts.begin(other, 'req-1', 'mac_insert', doc('RESET-CONTENT', 'doc-reset'));
  receipts.finish(otherSaved, 'saved');

  assert.throws(
    () => receipts.begin(owner, 'req-2', 'mac_insert', doc('RESET-CONTENT', 'doc-reset')),
    /已执行/,
  );

  // clear() mirrors an explicit reset/new task for one owner only.
  receipts.clear(owner);
  assert.throws(() => receipts.finish(saved, 'saved'), /未找到/);
  const fresh = receipts.begin(owner, 'req-2', 'mac_insert', doc('RESET-CONTENT', 'doc-reset'));
  assert.match(fresh, UUID);
  assert.notEqual(fresh, saved);
  receipts.finish(fresh, 'saved');
  assert.throws(
    () => receipts.begin(owner, 'req-3', 'mac_insert', doc('RESET-CONTENT', 'doc-reset')),
    /已执行/,
  );
  const freshMail = receipts.begin(owner, 'req-2', 'mail_draft', draft('RESET-MAIL'));
  assert.match(freshMail, UUID);
  receipts.finish(freshMail, 'observed');

  // Other owners keep their confirmed write protection untouched.
  assert.equal(rowCount(db, owner), 2);
  assert.equal(rowCount(db, other), 1);
  assert.throws(
    () => receipts.begin(other, 'req-2', 'mac_insert', doc('RESET-CONTENT', 'doc-reset')),
    /已执行/,
  );
  assert.equal(receipts.list(other).find((row) => row.id === otherSaved)?.status, 'saved');
  db.close();
});
