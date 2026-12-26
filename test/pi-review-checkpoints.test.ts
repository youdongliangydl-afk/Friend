import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { ReviewCheckpoints, reviewScope } from '../src/pi/review-checkpoints';

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-checkpoints-')));
  let catalog = new PiCatalog(root);
  let at = 10000;
  let ledger = new ReviewCheckpoints(catalog.db, () => at, 'boot1');
  t.after(() => {
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  });
  const owner = catalog.create(
    {
      profiles: [],
      defaultMode: 'steer',
      permission: 'ask',
      webProvider: 'duckduckgo',
      webConfigured: false,
    },
    { kind: 'assistant' },
  );
  const binding = {
    owner: owner.id,
    delegationId: 'delegated',
    taskId: 'task',
    runId: 'run',
    sessionId: 'session',
    authority: 3,
    scope: reviewScope('one'),
    inputVersion: reviewScope('version'),
    total: 1,
  };
  const send = (id: string, received = true) => {
    const s = catalog.get(owner.id);
    catalog.admit(
      s,
      { id, text: 'internal', mode: 'followUp', attachments: [], status: 'queued' },
      true,
      true,
    );
    assert.equal(ledger.attempt(id)?.phase, 'admitted');
    catalog.inputs.dispatch(s, id);
    assert.equal(ledger.attempt(id)?.phase, 'dispatching');
    if (received) {
      catalog.mark(id, s.id, 'consumed', 'entry-' + id);
      assert.equal(ledger.attempt(id)?.phase, 'received');
    }
  };
  return {
    get ledger() {
      return ledger;
    },
    get db() {
      return catalog.db;
    },
    get catalog() {
      return catalog;
    },
    binding,
    send,
    advance: (by: number) => (at += by),
    boot() {
      catalog.close();
      catalog = new PiCatalog(root);
      ledger = new ReviewCheckpoints(catalog.db, () => at, randomUUID());
    },
  };
}

test('B01 a previously reserved unposted request keeps the same id and cannot be claimed twice', (t) => {
  const f = fixture(t),
    b = f.binding;
  const step = f.ledger.begin(b, 'user-grant', 'manual');
  const id = 'first';
  const at = f.ledger.claim(step.step_id, b, 'new', id)!;
  assert.equal(f.ledger.claim(step.step_id, b, 'new', 'other'), undefined);
  assert.equal(f.ledger.claim(step.step_id, b, 'resume', id), undefined);
  f.boot();
  assert.equal(f.ledger.claim(step.step_id, { ...b, authority: 4 }, 'resume', id), undefined);
  assert.equal(f.ledger.claim(step.step_id, b, 'resume', id)?.attempt_id, at.attempt_id);
  f.catalog.admit(
    f.catalog.get(b.owner),
    { id, text: 'internal', mode: 'followUp', attachments: [], status: 'queued' },
    true,
    true,
  );
  f.boot();
  assert.equal(f.ledger.rearm(b.owner, id), false);
  assert.equal(f.ledger.claim(step.step_id, b, 'resume', id)?.attempt_id, at.attempt_id);
  assert.equal(f.ledger.rearm(b.owner, id), true);
  assert.equal(f.ledger.rearm('other', id), false);
  f.db.prepare("UPDATE commands SET state='queued' WHERE id=?").run(id);
  f.catalog.inputs.dispatch(f.catalog.get(b.owner), id);
  f.boot();
  assert.equal(f.ledger.claim(step.step_id, b, 'resume', id), undefined);
  f.ledger.interrupted(f.ledger.find(step.step_id)!);
  assert.equal(f.ledger.claim(step.step_id, b, 'auto', 'second'), undefined);
  assert.equal(f.ledger.find(step.step_id)?.auto_used, 0);
});

test('B06 reservations charge first, survive new processes and cannot multiply across steps', (t) => {
  const f = fixture(t),
    b = f.binding;
  for (let i = 1; i <= 3; i++) {
    const step = f.ledger.begin(b, 'grant-' + i, i === 1 ? 'initial' : 'manual');
    const first = f.ledger.claim(step.step_id, b, 'new', 'original-' + i)!;
    f.send(first.request_id);
    const cut = f.ledger.interrupted(f.ledger.find(step.step_id)!);
    assert.equal(cut.deadline, 1810000);
    f.advance(5000);
    const attempt = f.ledger.claim(cut.step_id, b, 'auto', 'retry-' + i);
    if (i === 3) {
      assert.equal(attempt, undefined);
      assert.equal(f.ledger.expire(cut), 'budget');
      break;
    }
    assert.ok(attempt);
    assert.equal(f.ledger.find(step.step_id)?.auto_used, i);
    f.boot();
    assert.equal(
      f.ledger.claim(step.step_id, b, 'resume', attempt.request_id)?.attempt_id,
      attempt.attempt_id,
    );
    f.send(attempt.request_id);
    assert.equal(f.ledger.claim(cut.step_id, b, 'auto', 'extra-' + i), undefined);
    assert.ok(!f.ledger.retire(cut, 'completed'));
    assert.ok(f.ledger.retire(f.ledger.find(cut.step_id)!, 'blocked', 'budget'));
    assert.equal(f.ledger.step(b.taskId, b.runId)?.auto_used, i);
  }
  f.db.prepare('DELETE FROM sessions WHERE id=?').run(b.owner);
  for (const table of ['steps', 'attempts', 'accounts'])
    assert.equal(f.db.prepare('SELECT count(*) n FROM pi_review_' + table).get()!.n, 0);
});

test('B06 deadline is absolute. Rolling time back or reopening late cannot refill the automatic allowance', (t) => {
  const f = fixture(t),
    b = f.binding;
  const step = f.ledger.begin(b, 'user', 'manual');
  const attempt = f.ledger.claim(step.step_id, b, 'new', 'original')!;
  f.send(attempt.request_id);
  const cut = f.ledger.interrupted(f.ledger.find(step.step_id)!);
  for (const delta of [-500, 1800500, 1]) {
    f.advance(delta);
    f.boot();
    assert.equal(f.ledger.expire(cut), 'expired');
    assert.equal(f.ledger.claim(step.step_id, b, 'auto', 'retry'), undefined);
    assert.equal(f.ledger.interrupted(cut).deadline, 1810000);
    assert.equal(f.ledger.find(step.step_id)?.auto_used, 0);
  }
});

test('B04 committing the verdict and consuming the attempt is atomic and a stale result cannot change it', (t) => {
  const f = fixture(t),
    b = f.binding;
  const step = f.ledger.begin(b, 'normal', 'initial');
  const attempt = f.ledger.claim(step.step_id, b, 'new', 'first')!;
  f.send(attempt.request_id);
  const current = f.ledger.find(step.step_id)!;
  assert.throws(() =>
    f.ledger.atomic(() => {
      assert.ok(f.ledger.retire(current, 'completed', undefined, 'verdict'));
      throw Error('crash');
    }),
  );
  assert.equal(f.ledger.attempt('first')?.phase, 'received');
  assert.ok(f.ledger.retire(current, 'completed', undefined, 'verdict'));
  f.boot();
  assert.deepEqual(f.ledger.unfinished(), []);
  assert.equal(f.ledger.retire(current, 'ended'), false);
  assert.equal(f.ledger.step(b.taskId, b.runId)?.terminal, 'verdict');
  assert.equal(f.ledger.claim(current.step_id, b, 'auto', 'no'), undefined);
});
