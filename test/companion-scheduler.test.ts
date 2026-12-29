import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import type { CompanionAlert, ProfileOption, SourceSample } from '../src/pi/companion-contract';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { Preparations } from '../src/pi/companion-preparations';
import { CompanionScheduler } from '../src/pi/companion-scheduler';
import type { PrivateWorkInput, PrivateWorkResult } from '../src/pi/companion-work';

const OWNER = 'scheduler-owner';
const OTHER = 'unselected-owner';
const DAY = 86_400_000;
const START = new Date(2026, 9, 6, 9).getTime();
const PROFILE: ProfileOption = {
  id: 'synthetic-model', label: 'Synthetic work result', identity: 'e'.repeat(64), active: true,
};
const WORK: PrivateWorkResult = {
  title: '评审材料', reason: '已核对同一版本', body: '已整理核对清单。', usage: 25, usageMeasured: true,
};
const SAMPLE: SourceSample = { kind: 'files', key: 'file:review', title: '评审资料', text: '合成来源，交付周五前核对。', at: START };

type Work = Omit<PrivateWorkInput, 'host'>;
type RunWork = (input: Work) => Promise<PrivateWorkResult>;

function stores(root: string, now: () => number) {
  const catalog = new PiCatalog(root);
  const db = catalog.db;
  return {
    catalog, policy: new CompanionPolicy(db, now), goals: new CompanionGoals(db, now),
    preparations: new Preparations(db, now), events: new CompanionEvents(db),
  };
}

function fixture(t: TestContext, options: { work?: RunWork; start?: number; root?: string } = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'friend-scheduler-'));
  let at = options.start ?? START;
  const now = () => at;
  const { catalog, goals, events, preparations, policy } = stores(root, now);
  const work: Work[] = [];
  const reads: string[] = [];
  const cleaned: string[] = [];
  const notifications: CompanionAlert[] = [];
  let samples = [SAMPLE];
  let changed = 0;
  let closed = false;
  const scheduler = new CompanionScheduler({
    policy, goals, events, preparations, now,
    atomic: fn => catalog.atomic(fn),
    current: owner => owner === OWNER,
    changed: () => { changed++; },
    urgent: (_, event) => { notifications.push(event); },
    profile: () => PROFILE,
    read: async (owner, kind, guard) => {
      assert.equal(owner, OWNER);
      guard.check();
      reads.push(kind);
      return samples.filter(sample => sample.kind === kind);
    },
    interests: () => [],
    work: async input => {
      input.check();
      work.push(input);
      return options.work ? options.work(input) : WORK;
    },
    clean: (owner, sessionId) => {
      assert.equal(owner, OWNER);
      cleaned.push(sessionId);
      return true;
    },
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    await scheduler.close();
    catalog.db.close();
  };
  t.after(async () => {
    await close();
    if (!options.root) rmSync(root, { recursive: true, force: true });
  });
  const tick = async (owner = OWNER) => {
    scheduler.tick(owner, true);
    do { await scheduler.settled(); } while (scheduler.busy);
  };
  return {
    catalog, preparations, goals, events, policy, scheduler, work, reads, notifications, cleaned, tick, close,
    setTime: (time: number) => { at = time; },
    setSamples: (next: SourceSample[]) => { samples = next; },
    changes: () => changed,
  };
}

function watched(f: ReturnType<typeof fixture>, scope = '/tmp/synthetic-scheduler-scope') {
  f.policy.update(OWNER, { proactive: true });
  f.policy.source(OWNER, 'files', true, scope, true);
  f.policy.model(OWNER, PROFILE.identity, ['apps', 'chat']);
  f.events.setBinding(OWNER, 'files', 'approved-synthetic-binding');
}

function longTerm(f: ReturnType<typeof fixture>, deadline?: number) {
  return f.goals.act(OWNER, { op: 'goalCreate', title: '核对项目交付', cadenceDays: 7, deadline }, 'goal-confirmation');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

function newWork() {
  const started = deferred<Work>();
  const done = deferred<PrivateWorkResult>();
  const work: RunWork = input => {
    started.resolve(input);
    return done.promise;
  };
  const wait = async (scheduler: CompanionScheduler) => Promise.race([
    started.promise,
    scheduler.settled().then(() => { throw Error('Expected the scheduler to dispatch a private Work session'); }),
  ]);
  return { work, wait, done };
}

test('authorized source preparation is owner-scoped, private, idempotent across restart, and reclaimed on expiry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-scheduler-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = fixture(t, { root });
  before.setSamples([{ ...SAMPLE, priority: 'urgent', validUntil: START + DAY }]);
  await before.tick();
  assert.deepEqual(before.reads, []);
  assert.equal(before.work.length, 0);

  watched(before);
  await before.tick(OTHER);
  assert.equal(before.work.length, 0);
  await before.tick();
  await before.tick();
  assert.equal(before.work.length, 1);
  assert.deepEqual(before.work[0].materials.map(material => material.key), [SAMPLE.key]);
  const [item] = before.preparations.list(OWNER);
  assert.ok(item);
  assert.deepEqual(before.preparations.list(OTHER), []);
  assert.deepEqual(before.scheduler.reference(OWNER, item), ['chat', 'apps']);
  assert.equal(before.events.list(OWNER).length, 1);
  assert.equal(before.notifications.length, 1);
  assert.equal(before.notifications[0].target, item.id);
  await before.close();

  const after = fixture(t, { root });
  after.setSamples([{ ...SAMPLE, priority: 'urgent', validUntil: START + DAY }]);
  await after.tick();
  assert.equal(after.work.length, 0);
  assert.equal(after.preparations.list(OWNER)[0].sessionId, item.sessionId);
  assert.equal(after.events.list(OWNER).length, 1);
  assert.deepEqual(after.notifications, []);
  after.setTime(START + DAY);
  await after.tick();
  assert.equal(after.work.length, 0);
  assert.deepEqual(after.preparations.list(OWNER), []);
  assert.deepEqual(after.cleaned, [item.sessionId]);
  assert.deepEqual(after.events.list(OWNER), []);
});

test('a confirmed goal stores the private outcome under its original matter alone', async t => {
  const f = fixture(t, { work: async () => ({
    ...WORK, body: JSON.stringify({
      body: '两条可复用的核对准则。',
      plan: { reason: '先核对实际产出。', stages: [{ title: '交付核对', tasks: ['核对版本'] }] },
    }),
  }) });
  const goal = longTerm(f);
  f.policy.model(OWNER, PROFILE.identity, ['chat']);
  await f.tick();
  await f.tick();
  assert.equal(f.work.length, 1);
  assert.deepEqual(f.work[0].materials, []);
  assert.match(f.work[0].task, /核对项目交付/);
  const [current] = f.goals.list(OWNER);
  assert.equal(current.id, goal.id);
  assert.equal(current.results.length, 1);
  assert.equal(current.results[0].body, '两条可复用的核对准则。');
  assert.equal(current.results[0].evidence?.sessionId, f.work[0].sessionId);
  assert.equal(current.stages[0].title, '交付核对');
  assert.equal(current.stages[0].done, false);
  assert.equal(current.progress, '');
  assert.deepEqual(f.preparations.list(OWNER), []);
  assert.deepEqual(f.events.list(OWNER), []);
  assert.equal(f.preparations.used(OWNER), 0);
  assert.equal(f.work[0].maxTokens, undefined);
});

test('invalid model envelope retains usage without committing an orphan goal artifact', async t => {
  const f = fixture(t, { work: async () => ({ ...WORK, body: '{"body":""}' }) });
  const goal = longTerm(f);
  f.policy.model(OWNER, PROFILE.identity, ['chat']);
  await f.tick();
  assert.equal(f.work.length, 1);
  assert.deepEqual(f.goals.get(OWNER, goal.id)?.results, []);
  assert.equal(f.preparations.used(OWNER), 0);
  const goalAttempt = f.catalog.db.prepare('SELECT used FROM pi_companion_preparation_attempts WHERE owner=? AND is_goal=1')
    .get(OWNER);
  assert.equal(goalAttempt?.used, WORK.usage);
  assert.equal(f.preparations.dataSessions(OWNER).some(session => session.state === 'goal'), false);
  assert.deepEqual(f.cleaned, [f.work[0].sessionId]);
});

test('source revocation rejects a late model artifact and settles the actual usage', async t => {
  const pending = newWork();
  const f = fixture(t, { work: pending.work });
  watched(f);
  f.scheduler.tick(OWNER);
  const work = await pending.wait(f.scheduler);
  try {
    f.policy.source(OWNER, 'files', false, '');
    f.events.setBinding(OWNER, 'files', '');
    f.scheduler.invalidate();
    assert.equal(work.signal.aborted, true);
    assert.throws(work.check, /授权|条件/);
  } finally {
    pending.done.resolve(WORK);
  }
  await f.scheduler.settled();
  await f.tick();
  assert.equal(f.work.length, 1);
  assert.deepEqual(f.preparations.list(OWNER), []);
  assert.deepEqual(f.events.list(OWNER), []);
  assert.deepEqual(f.cleaned, [work.sessionId]);
  assert.equal(f.preparations.used(OWNER), WORK.usage);
});

test('pause invalidates a goal run and the accepted work remains resumable', async t => {
  const pending = newWork();
  const f = fixture(t, { work: pending.work });
  const goal = longTerm(f);
  f.policy.model(OWNER, PROFILE.identity, ['chat']);
  f.scheduler.tick(OWNER);
  const work = await pending.wait(f.scheduler);
  let paused;
  try {
    paused = f.goals.act(OWNER, { op: 'goalUpdate', action: 'pause', id: goal.id, version: goal.version });
    f.scheduler.invalidate(goal.id);
    assert.equal(work.signal.aborted, true);
    assert.throws(work.check, /授权|条件/);
  } finally {
    pending.done.resolve(WORK);
  }
  await f.scheduler.settled();
  assert.equal(f.goals.get(OWNER, goal.id)?.state, 'paused');
  assert.deepEqual(f.goals.get(OWNER, goal.id)?.results, []);
  assert.deepEqual(f.cleaned, [work.sessionId]);
  await f.tick();
  assert.equal(f.work.length, 1);

  f.goals.act(OWNER, { op: 'goalUpdate', action: 'resume', id: goal.id, version: paused.version });
  await f.tick();
  assert.equal(f.work.length, 2);
  assert.notEqual(f.work[1].sessionId, work.sessionId);
  assert.equal(f.goals.get(OWNER, goal.id)?.results.length, 1);
  assert.deepEqual(f.preparations.list(OWNER), []);
});

test('model reservations enforce the remaining monthly quota and renew only on a local month boundary', async t => {
  const f = fixture(t, { work: async input => ({ ...WORK, usage: input.maxTokens ?? 25 }) });
  watched(f);
  f.policy.update(OWNER, { monthlyLimit: 100 });
  f.setSamples([
    { ...SAMPLE, priority: 'important' },
    { ...SAMPLE, key: 'file:next', title: '另一份材料', priority: 'important' },
  ]);
  await f.tick();
  await f.tick();
  assert.equal(f.work.length, 1);
  assert.equal(f.work[0].maxTokens, 100);
  assert.equal(f.preparations.used(OWNER), 100);
  assert.match(f.scheduler.status(OWNER) ?? '', /额度不足/);
  assert.equal(f.preparations.list(OWNER).length, 1);

  f.setTime(START + DAY);
  await f.tick();
  assert.equal(f.work.length, 1);
  f.setTime(new Date(2026, 10, 1).getTime());
  f.scheduler.tick(OWNER);
  await f.scheduler.settled();
  assert.equal(f.work.length, 2);
  assert.notEqual(f.work[1].materials[0].key, f.work[0].materials[0].key);
  assert.equal(f.preparations.used(OWNER), 100);
  assert.equal(f.preparations.list(OWNER).length, 1);
});

test('a deadline alert honors quiet hours and repeated ticks only publish after quiet hours once', async t => {
  const f = fixture(t);
  f.policy.update(OWNER, { proactive: true, quietStart: 8 * 60, quietEnd: 10 * 60 });
  const goal = longTerm(f, START);
  const before = f.changes();
  f.scheduler.tick(OWNER);
  await f.scheduler.settled();
  assert.equal(f.goals.get(OWNER, goal.id)?.state, 'paused');
  assert.ok(f.changes() > before);
  assert.deepEqual(f.events.list(OWNER), []);
  assert.equal(f.work.length, 0);
  f.setTime(START + 2 * 60 * 60_000);
  await f.tick();
  await f.tick();
  const [event] = f.events.list(OWNER);
  assert.equal(f.events.list(OWNER).length, 1);
  assert.equal(event.category, 'goal');
  assert.equal(event.target, goal.id);
  assert.match(event.text, /截止时间/);
  assert.deepEqual(f.notifications, []);
});

test('zero budget blocks even forced exploration and leaves confirmed goal rounds available', async t => {
  const f = fixture(t);
  watched(f);
  f.policy.update(OWNER, { monthlyLimit: 0 });
  const goal = longTerm(f);
  await f.tick();
  assert.equal(f.work.length, 1);
  assert.equal(f.work[0].goalReview, true);
  assert.equal(f.work[0].maxTokens, undefined);
  assert.equal(f.goals.get(OWNER, goal.id)?.results.length, 1);
  assert.equal(f.preparations.used(OWNER), 0);
  assert.deepEqual(f.reads, []);
  f.policy.update(OWNER, {monthlyLimit: 200_000});
  f.scheduler.invalidate();
  f.scheduler.tick(OWNER);
  await f.scheduler.settled();
  assert.equal(f.work.length, 2);
  assert.equal(f.preparations.used(OWNER), WORK.usage);
  const [ready] = f.preparations.list(OWNER);
  const item = f.preparations.adopt(OWNER,ready.id,ready.version);
  assert.ok(item);
  f.policy.update(OWNER, {monthlyLimit: 0});
  await f.scheduler.revise(OWNER,item.id,item.version,'补充标题');
  assert.equal(f.work[2].followup, true);
  assert.equal(f.work[2].maxTokens, undefined);
  assert.equal(f.preparations.used(OWNER), WORK.usage);
});

test('unreported usage remains reserved, never shown as measured or spent twice on retry', async t => {
  const f = fixture(t, {work:async ()=>({...WORK, usageMeasured:false})});
  watched(f);
  f.policy.update(OWNER,{monthlyLimit: 12_000});
  await f.tick();
  f.setSamples([{...SAMPLE,key:'next'}]);
  await f.tick();
  assert.equal(f.work.length,1);
  assert.equal(f.preparations.used(OWNER),0);
  assert.equal(f.preparations.monthlyUsage(OWNER).reserved,12_000);
  assert.match(f.scheduler.status(OWNER)??'', /本月主动工作可用额度不足/);
});

test('leap day exhaustion pauses autonomous work only and reopens without a manual refresh at midnight', async t => {
  const reset = new Date(2028,2,1).getTime();
  const f = fixture(t, {start:reset-60_000});
  watched(f);
  f.policy.update(OWNER, {monthlyLimit: 25});
  f.setSamples([{...SAMPLE, at:reset-60_000}]);
  await f.tick();
  assert.equal(f.preparations.used(OWNER), 25);
  const goal = longTerm(f);
  f.setSamples([{...SAMPLE,key:'next',at:reset-60_000}]);
  await f.tick();
  assert.equal(f.work.length, 2);
  assert.ok(f.work[1].goalReview);
  assert.equal(f.goals.get(OWNER, goal.id)?.results.length, 1);
  assert.equal(f.preparations.used(OWNER), 25);
  assert.equal(f.preparations.monthlyUsage(OWNER).resetAt, reset);
  f.setTime(reset);
  f.scheduler.tick(OWNER);
  await f.scheduler.settled();
  assert.equal(f.work.length, 3);
  assert.equal(f.work[2].materials[0].key, 'next');
  assert.equal(f.preparations.used(OWNER), 25);
  assert.equal(f.preparations.monthlyUsage(OWNER).resetAt, new Date(2028,3,1).getTime());
});
