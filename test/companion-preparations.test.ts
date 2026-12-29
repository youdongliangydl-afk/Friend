import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Preparations, type PreparationClaim, type PreparationLease } from '../src/pi/companion-preparations';

const minute = 60_000;
const day = minute * 60 * 24;
const initialTime = new Date(2026, 0, 2, 9).getTime();
const binding = { grant: 'authorised local source at version 1', trigger: 'fixture source change' };
const result = { title: 'Synthetic source report', reason: 'Source changed', body: 'Verified contents',
  source: 'Synthetic files', priority: 'normal' } as const;

function candidate(patch: Partial<PreparationClaim> = {}): PreparationClaim {
  return {
    ...binding, id: randomUUID(), sessionId: randomUUID(), kind: 'files', key: 'synthetic path',
    fingerprint: 'source version 1', estimate: 100,
    ...patch,
  };
}

function commit(store: Preparations, lease: PreparationLease | undefined, used = 25) {
  assert.ok(lease);
  const item = store.finish(lease, { binding, result, used });
  assert.ok(item);
  return item;
}

test('leases bind the owner, source grant, trigger and work session, and still account for denied publication', () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const input = candidate({ validUntil: now + 3 * minute });
  const lease = store.claim('alice', input);
  assert.ok(lease);
  assert.equal(store.claim('alice', { ...input, sessionId: randomUUID() }), undefined);
  assert.equal(store.claim('bob', input), undefined);
  assert.equal(store.check(lease, binding), true);
  assert.equal(store.check({ ...lease, owner: 'bob' }, binding), false);
  assert.equal(store.check(lease, { ...binding, trigger: 'other observation' }), false);
  assert.equal(store.renew(lease, { ...binding, grant: 'changed grant' }), false);
  now += minute + 30_000;
  assert.equal(store.renew(lease, binding), true);
  now += minute + 29_999;
  assert.equal(store.check(lease, binding), true);
  now++;
  assert.equal(store.check(lease, binding), false);
  assert.equal(store.renew(lease, binding), false);
  store.account(lease, 28);
  assert.equal(store.finish(lease, { binding, result, used: 30 }), undefined);
  assert.equal(store.finish(lease, { binding, result, used: 30 }), undefined);
  assert.equal(store.used('alice'), 30);
  assert.equal(store.used('bob'), 0);
  assert.deepEqual(store.list('alice'), []);

  const changedGrant = { ...binding, grant: 'changed grant' };
  const other = store.claim('bob', candidate());
  assert.ok(other);
  assert.equal(store.finish(other, { binding: changedGrant, result, used: 11 }), undefined);
  assert.equal(store.used('bob'), 11);
});

test('a refreshed recommendation keeps its matter ID and first publication deadline, with atomic one-time adoption', async () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const initial = commit(store, store.claim('alice', candidate()));
  now += day;
  const refreshed = store.claim('alice', candidate({ fingerprint: 'source version 2', validUntil: now + 2 * day }));
  assert.ok(refreshed);
  assert.equal(refreshed.id, initial.id);
  assert.equal(store.list('alice')[0].sessionId, initial.sessionId);
  const current = commit(store, refreshed);
  assert.equal(current.published, initial.published);
  assert.equal(current.expires, now + 2 * day);
  assert.equal(current.version, initial.version + 1);
  assert.equal(store.adopt('bob', current.id, current.version), undefined);
  assert.equal(store.adopt('alice', current.id, initial.version), undefined);
  assert.equal(store.ignore('alice', current.id, initial.version), false);
  assert.throws(() => store.adopt('alice', current.id, current.version, () => { throw Error('promotion was rejected'); }),
    /promotion was rejected/);
  assert.equal(store.get('alice', current.id)?.state, 'ready');
  let promotes = 0;
  const adopt = () => store.adopt('alice', current.id, current.version, () => { promotes++; });
  const adopted = adopt();
  assert.ok(adopted);
  assert.deepEqual(adopt(), adopted);
  assert.equal(promotes, 1);
  assert.equal(adopted.id, current.id);
  assert.equal(adopted.sessionId, current.sessionId);
  assert.equal(store.ignore('alice', adopted.id, adopted.version), false);
  const edited = store.updateAdopted('alice', adopted.id, adopted.version, { ...result, body: 'User requested edit' });
  assert.equal(edited?.sessionId, current.sessionId);
  assert.equal(edited?.body, 'User requested edit');
  assert.equal(store.updateAdopted('alice', adopted.id, adopted.version, result), undefined);

  now += 8 * day;
  const removed: string[] = [];
  await store.cleanup('alice', (owner, sid, matter) => {
    assert.equal(owner, 'alice');
    assert.equal(matter, current.id);
    removed.push(sid);
    return true;
  });
  assert.deepEqual(removed, [initial.sessionId]);
  assert.equal(store.get('alice', adopted.id)?.state, 'adopted');
});

test('ignore and exact expiry fence a concurrent refresh, remove data and persist dedup across restart', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'friend-preparations-'));
  const path = join(folder, 'preparations.sqlite');
  let db = new DatabaseSync(path);
  let now = initialTime;
  try {
    let store = new Preparations(db, () => now);
    const initial = commit(store, store.claim('alice', candidate()));
    const refresh = store.claim('alice', candidate({ fingerprint: 'refresh underway' }));
    assert.ok(refresh);
    assert.equal(store.ignore('alice', initial.id, initial.version), true);
    assert.equal(store.ignore('alice', initial.id, initial.version), true);
    assert.equal(store.check(refresh, binding), false);
    assert.equal(store.finish(refresh, { binding, result, used: 4 }), undefined);
    assert.equal(store.adopt('alice', initial.id, initial.version), undefined);

    db.close();
    db = new DatabaseSync(path);
    store = new Preparations(db, () => now);
    assert.equal(store.claim('alice', candidate()), undefined);
    const fresh = commit(store, store.claim('alice', candidate({ fingerprint: 'substantive new change' })));
    assert.notEqual(fresh.id, initial.id);
    assert.equal(fresh.expires, fresh.published + 7 * day);
    now = fresh.expires - 1;
    assert.deepEqual(store.get('alice', fresh.id), fresh);
    now++;
    assert.equal(store.get('alice', fresh.id), undefined);
    assert.equal(store.adopt('alice', fresh.id, fresh.version), undefined);
    assert.equal(store.expire('alice'), 1);
    const removed = new Set<string>();
    await store.cleanup('bob', () => { assert.fail('owner data escaped'); });
    await store.cleanup('alice', (_owner, sid) => {
      assert.equal(removed.has(sid), false);
      removed.add(sid);
      return true;
    });
    assert.deepEqual(removed, new Set([initial.sessionId, refresh.sessionId, fresh.sessionId]));
    assert.deepEqual(store.exportData('alice'), []);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the monthly owner cap reserves competing work across calls, then settles all measured usage', () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const first = store.claim('alice', candidate({ monthlyLimit: 150 }));
  assert.ok(first);
  assert.equal(store.claim('alice', candidate({ key: 'second source', monthlyLimit: 150 })), undefined);
  store.account(first, 25);
  store.finish(first, { used: 40 });
  assert.equal(store.used('alice'), 40);
  const next = store.claim('alice', candidate({ key: 'second source', monthlyLimit: 150 }));
  assert.ok(next);
  commit(store, next, 115);
  assert.equal(store.used('alice'), 155);
  assert.equal(store.claim('alice', candidate({ key: 'third source', estimate: 1, monthlyLimit: 150 })), undefined);
  assert.ok(store.claim('bob', candidate({ monthlyLimit: 150 })));
  now += day;
  assert.equal(store.used('alice'), 155);
  now = new Date(2026, 1, 1).getTime();
  assert.equal(store.used('alice'), 0);
  assert.ok(store.claim('alice', candidate({ key: 'third source', monthlyLimit: 150 })));
});

test('interruptions reserve uncertain usage and require cleanup before a fenced retry', async () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const first = store.claim('alice', candidate({ monthlyLimit: 150 }));
  assert.ok(first);
  store.account(first, 23);
  now += 2 * minute;
  assert.equal(store.expire('alice'), 0);
  assert.equal(store.check(first, binding), false);
  assert.equal(store.claim('alice', candidate({ monthlyLimit: 150 })), undefined);
  assert.equal(store.used('alice'), 23);

  let attempts = 0;
  await store.cleanup('alice', () => {
    attempts++;
    return false;
  });
  now += minute - 1;
  await store.cleanup('alice', () => assert.fail('cleanup retried before its delay'));
  now++;

  let release: () => void = () => assert.fail('cleanup has not started');
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const cleanup = store.cleanup('alice', async (owner, sid, matter) => {
    assert.deepEqual({ owner, sid, matter }, { owner: first.owner, sid: first.sessionId, matter: first.id });
    attempts++;
    await blocked;
    return { removed: true, used: 34 };
  });
  const secondReader = new Preparations(db, () => now);
  await secondReader.cleanup('alice', () => assert.fail('cleanup already claimed'));
  assert.equal(store.claim('alice', candidate({ monthlyLimit: 150 })), undefined);
  release();
  await cleanup;
  assert.equal(attempts, 2);
  assert.equal(store.used('alice'), 34);

  const second = store.claim('alice', candidate({ monthlyLimit: 150 }));
  assert.ok(second);
  assert.equal(second.id, first.id);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.notEqual(second.token, first.token);
  assert.equal(second.attempt, 2);
  assert.equal(store.finish(first, { binding, result, used: 35 }), undefined);
  assert.equal(store.finish(first, { binding, result, used: 35 }), undefined);
  const published = commit(store, second, 50);
  assert.equal(published.id, first.id);
  assert.equal(published.sessionId, second.sessionId);
  assert.equal(store.used('alice'), 85);
});

test('goal results stay off recommendation surfaces and scoped data purge preserves adopted work', async () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const candidateItem = commit(store, store.claim('alice', candidate({ key: 'plain recommendation' })));
  const adopted = store.adopt('alice', candidateItem.id, candidateItem.version);
  assert.ok(adopted);
  const goal = commit(store, store.claim('alice', candidate({ goalId: randomUUID(), monthlyLimit: 0 })));
  assert.ok(goal.goalId);
  assert.equal(store.get('alice', goal.id), undefined);
  assert.equal(store.adopt('alice', goal.id, goal.version), undefined);
  now += 8 * day;
  assert.equal(store.expire('alice'), 0);
  assert.deepEqual(store.list('alice'), [adopted]);
  assert.deepEqual(new Set(store.exportData('alice', initialTime, initialTime)), new Set([adopted, goal]));
  assert.deepEqual(store.exportData('bob'), []);

  const pending = store.claim('alice', candidate({ key: 'pending' }));
  assert.ok(pending);
  assert.deepEqual(store.dataSessions('alice', now, now), [{
    id: pending.id, sessionId: pending.sessionId, created: now, state: 'pending',
  }]);
  assert.equal(store.purgeData('alice', now, now), 0);
  assert.equal(store.check(pending, binding), false);
  assert.equal(store.purgeData('alice', initialTime, initialTime), 2);
  assert.deepEqual(store.list('alice'), []);
  const removed = new Set<string>();
  await store.cleanup('alice', (_owner, sid) => {
    removed.add(sid);
    return true;
  });
  assert.deepEqual(removed, new Set([goal.sessionId, pending.sessionId]));

  assert.equal(store.restoreData('alice', [adopted, goal]), 2);
  assert.equal(store.restoreData('bob', [adopted, goal]), 0);
  assert.equal(store.restoreData('alice', [adopted, goal]), 0);
  assert.deepEqual(store.list('alice'), [adopted]);
  assert.deepEqual(new Set(store.exportData('alice')), new Set([adopted, goal]));
});

test('month-end reservations survive a reopen, resolve once and never borrow from a different month', t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-monthly-reservations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.sqlite');
  const resetAt = new Date(2027, 0, 1).getTime();
  let now = resetAt - 30_000;
  using db = new DatabaseSync(path);
  const store = new Preparations(db, () => now);
  const first = store.claim('one', candidate({monthlyLimit: 150}));
  assert.ok(first);
  using db2 = new DatabaseSync(path);
  const other = new Preparations(db2, () => now);
  store.account(first, 18);
  assert.deepEqual(other.monthlyUsage('one'), {used: 18, reserved: 82, resetAt});
  assert.equal(other.claim('one', candidate({key: 'second', monthlyLimit: 150, estimate: 51})), undefined);
  const second = other.claim('one', candidate({key: 'second', monthlyLimit: 150, estimate: 50}));
  assert.ok(second);
  other.finish(second, {retryable: true});
  assert.deepEqual(store.monthlyUsage('one'), {used: 18, reserved: 132, resetAt});
  assert.equal(store.claim('one', candidate({key: 'third', monthlyLimit: 150, estimate: 1})), undefined);
  now = resetAt;
  commit(store, store.claim('one', candidate({key: 'third', monthlyLimit: 150})), 64);
  store.finish(first, {used: 23});
  store.finish(first, {used: 23});
  other.finish(second, {used: 6});
  assert.deepEqual(store.monthlyUsage('one'), {used: 64, reserved: 0, resetAt: new Date(2027, 1, 1).getTime()});
  assert.deepEqual(other.monthlyUsage('one', resetAt-1), {used: 29, reserved: 0, resetAt});
});

test('historical intensity rows in the local month count toward the new budget, except explicit goals', () => {
  using db = new DatabaseSync(':memory:');
  const now = new Date(2028, 1, 29, 23, 59).getTime();
  const store = new Preparations(db, () => now);
  for (const [dayKey, mode, goal] of [[20280131,'light',0],[20280201,'active',0],[20280228,'balanced',0],
    [20280229,'balanced',1]] as const) {
    db.prepare(`INSERT INTO pi_companion_preparation_attempts
      VALUES(?,?,?,?,1,'legacy',0,0,?,?,?,100,70,'settled')`).run(randomUUID(), 'owner', randomUUID(), randomUUID(), dayKey, mode, goal);
  }
  assert.deepEqual(store.monthlyUsage('owner'), {used: 140, reserved: 0, resetAt: new Date(2028, 2, 1).getTime()});
  assert.equal(store.claim('owner', candidate({estimate: 1, monthlyLimit: 140})), undefined);
  assert.ok(store.claim('owner', candidate({estimate: 1, monthlyLimit: 141})));
});

test('selective deletion forgets the matter without refunding usage, and full erasure also clears the aggregate', () => {
  using db = new DatabaseSync(':memory:');
  let now = initialTime;
  const store = new Preparations(db, () => now);
  const item = commit(store, store.claim('owner', candidate({monthlyLimit: 100})), 60);
  now++;
  commit(store, store.claim('owner', candidate({key:'next', monthlyLimit: 100, estimate:40})), 40);
  assert.equal(store.purgeData('owner', initialTime, initialTime), 1);
  assert.equal(store.get('owner', item.id), undefined);
  assert.equal(store.used('owner'), 100);
  assert.equal(store.claim('owner', candidate({key:'extra', monthlyLimit:100, estimate:1})), undefined);
  assert.equal(store.purgeData('owner'), 1);
  assert.equal(store.used('owner'), 100);
  assert.equal(store.monthlyUsage('owner', new Date(2026, 1, 1).getTime()).used, 0);
  assert.equal(store.purgeData('owner', undefined, undefined, undefined, true), 0);
  assert.equal(store.used('owner'), 0);
});

test('the 10 million token budget survives explicit work, New Year, duplicate receipts and a restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-budget-new-year-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root, 'usage.sqlite');
  let now = new Date(2026,11,30,21).getTime();
  const monthlyLimit = 10_000_000;
  {
    using db = new DatabaseSync(path);
    const store = new Preparations(db, () => now);
    const prior = store.claim('owner', candidate({monthlyLimit,estimate:3_200_000}));
    assert.ok(prior);
    store.finish(prior,{used:3_200_000});
    now = new Date(2026,11,31,23,59).getTime();
    const explicit = store.claim('owner', candidate({monthlyLimit,goalId:randomUUID(),estimate:900_000}));
    assert.ok(explicit);
    store.finish(explicit, {used:900_000});
    assert.equal(monthlyLimit - store.used('owner'),6_800_000);
    now = new Date(2027,0,1).getTime();
    assert.equal(store.used('owner'),0);
    store.finish(prior,{used:3_200_000});
    assert.equal(store.used('owner'),0);
    commit(store,store.claim('owner',candidate({monthlyLimit,estimate:400_000,key:'january'})),400_000);
  }
  using reopened = new DatabaseSync(path);
  const store = new Preparations(reopened, () => now);
  assert.equal(monthlyLimit - store.used('owner'),9_600_000);
});
