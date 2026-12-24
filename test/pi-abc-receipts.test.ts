import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MacReceipts, MAX_RECEIPTS } from '../src/pi/mac-receipts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const owner = 'owner-1';
const text = (value: string) => ({ pid: 42, window: 'w-1', element: 'e-1', text: value });
const draft = (body: string) => ({ to: 'alice@example.com', subject: 'Weekly plan', body });

test('registers only mac_insert and mail_draft writes', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  assert.equal(receipts.begin(owner, 'r1', 'mac_press', { pid: 1, window: 'w', element: 'e' }), '');
  assert.equal(receipts.begin(owner, 'r1', 'mac_input', { pid: 1, window: 'w', action: 'type' }), '');
  assert.equal(receipts.begin(owner, 'r1', 'mac_screenshot', { pid: 1, window: 'w' }), '');
  assert.deepEqual(receipts.list(owner), []);

  const inserted = receipts.begin(owner, 'r1', 'mac_insert', text('hello'));
  const mailed = receipts.begin(owner, 'r1', 'mail_draft', draft('hello'));
  assert.match(inserted, UUID);
  assert.match(mailed, UUID);
  assert.equal(receipts.list(owner).length, 2);
  db.close();
});

test('rejects replay within one request regardless of window or element changes', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  receipts.begin(owner, 'r1', 'mac_insert', text('hello'));
  assert.throws(
    () =>
      receipts.begin(owner, 'r1', 'mac_insert', {
        pid: 42,
        window: 'w-2',
        element: 'e-9',
        text: 'hello',
      }),
    /相同写入/,
  );
  assert.equal(receipts.begin(owner, 'r1', 'mac_insert', text('hello world')).length, 36);
  assert.equal(receipts.begin(owner, 'r1', 'mac_insert', { ...text('hello'), pid: 43 }).length, 36);

  receipts.begin(owner, 'r1', 'mail_draft', draft('hello'));
  assert.throws(() => receipts.begin(owner, 'r1', 'mail_draft', draft('hello')), /相同写入/);
  assert.equal(receipts.begin(owner, 'r1', 'mail_draft', draft('hello again')).length, 36);
  db.close();
});

test('unfinished or uncertain writes block across requests until checked', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  const first = receipts.begin(owner, 'r1', 'mac_insert', text('keep'));
  assert.throws(() => receipts.begin(owner, 'r2', 'mac_insert', text('keep')), /结果不明/);
  receipts.finish(first, 'uncertain');
  assert.throws(() => receipts.begin(owner, 'r3', 'mac_insert', text('keep')), /结果不明/);

  receipts.finish(first, 'rejected');
  const retried = receipts.begin(owner, 'r4', 'mac_insert', text('keep'));
  assert.match(retried, UUID);
  assert.notEqual(retried, first);
  receipts.finish(retried, 'saved');
  assert.throws(() => receipts.begin(owner, 'r5', 'mac_insert', text('keep')), /已执行/);
  assert.equal(receipts.list(owner).length, 1);
  assert.equal(receipts.list(owner)[0].status, 'saved');
  db.close();
});

test('finish validates status and existing record', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  const id = receipts.begin(owner, 'r1', 'mail_draft', draft('body'));
  assert.equal(receipts.list(owner)[0].status, 'pending');
  assert.throws(() => receipts.finish('missing', 'saved'), /未找到/);
  assert.throws(() => receipts.finish(id, 'pending' as never), /无效/);
  receipts.finish(id, 'observed');
  assert.equal(receipts.list(owner)[0].status, 'observed');
  assert.throws(() => receipts.finish(id, 'rejected'), /已确认/);
  const rejected = receipts.begin(owner, 'r2', 'mac_insert', text('drop'));
  receipts.finish(rejected, 'rejected');
  assert.throws(() => receipts.finish(rejected, 'saved'), /已拒绝/);
  db.close();
});

test('list exposes status without plaintext content', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  receipts.begin(owner, 'r1', 'mac_insert', text('TOP-SECRET-DOCUMENT'));
  receipts.begin(owner, 'r1', 'mail_draft', {
    to: 'victim@example.com',
    subject: 'PRIVATE SUBJECT',
    body: 'PRIVATE BODY',
  });
  const output = JSON.stringify(receipts.list(owner));
  assert.ok(!output.includes('TOP-SECRET-DOCUMENT'));
  assert.ok(!output.includes('victim@example.com'));
  assert.ok(!output.includes('PRIVATE SUBJECT'));
  assert.ok(!output.includes('PRIVATE BODY'));
  const raw = db.prepare('SELECT * FROM mac_receipts').all();
  const stored = JSON.stringify(raw);
  assert.ok(!stored.includes('TOP-SECRET-DOCUMENT'));
  assert.ok(!stored.includes('victim@example.com'));
  assert.ok(!stored.includes('PRIVATE SUBJECT'));
  assert.ok(!stored.includes('PRIVATE BODY'));
  db.close();
});

test('unfinished writes become uncertain after restart and still block replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-receipts-'));
  const file = join(dir, 'receipts.db');
  const db = new DatabaseSync(file);
  try {
    const first = new MacReceipts(db);
    const id = first.begin(owner, 'r1', 'mac_insert', text('survive'));
    db.close();

    const reopened = new DatabaseSync(file);
    const receipts = new MacReceipts(reopened);
    assert.equal(receipts.list(owner)[0].id, id);
    assert.equal(receipts.list(owner)[0].status, 'uncertain');
    assert.throws(() => receipts.begin(owner, 'r2', 'mac_insert', text('survive')), /结果不明/);
    receipts.finish(id, 'rejected');
    assert.match(receipts.begin(owner, 'r2', 'mac_insert', text('survive')), UUID);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clear removes only the owner records and old records stay bounded', () => {
  const db = new DatabaseSync(':memory:');
  const receipts = new MacReceipts(db);
  let firstId = '';
  let lastId = '';
  for (let i = 0; i < MAX_RECEIPTS + 20; i++) {
    lastId = receipts.begin(owner, 'bulk', 'mac_insert', text(`line ${i}`));
    if (!firstId) firstId = lastId;
    receipts.finish(lastId, 'saved');
  }
  receipts.begin('owner-2', 'r1', 'mac_insert', text('other'));
  const rows = receipts.list(owner);
  assert.equal(rows.length, MAX_RECEIPTS);
  assert.ok(!rows.some((row) => row.id === firstId));
  assert.equal(rows[0].id, lastId);
  receipts.clear(owner);
  assert.deepEqual(receipts.list(owner), []);
  assert.equal(receipts.list('owner-2').length, 1);
  db.close();
});
