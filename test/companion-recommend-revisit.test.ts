import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiCatalog } from '../src/pi/catalog';
import test, { type TestContext } from 'node:test';
import type { SourceSample } from '../src/pi/companion-contract';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { Preparations } from '../src/pi/companion-preparations';
import { CompanionScheduler } from '../src/pi/companion-scheduler';
import { readCompanionFiles, sourceDirectory } from '../src/pi/companion-sources-local';
import { skippedPreparation } from '../src/pi/companion-work-artifact';

const owner = 'revisit';
const day = 86_400_000;
const profile = { id: 'fixture', identity: 'a'.repeat(64), label: 'fixture', active: true };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-recommendation-'));
  const { db } = new PiCatalog(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { at: Date.now() + 1000 };
  const now = () => clock.at;
  const policy = new CompanionPolicy(db, now);
  const events = new CompanionEvents(db);
  const goals = new CompanionGoals(db, now);
  const preparations = new Preparations(db, now);
  policy.update(owner, { proactive: true });
  policy.model(owner, profile.identity, ['apps', 'chat']);
  policy.source(owner, 'files', true, '/synthetic', true);
  events.setBinding(owner, 'files', 'synthetic');
  let samples: SourceSample[] = [];
  const runs: string[] = [];
  const cleaned: string[] = [];
  const hooks = { valid: true, during: () => {} };
  const scheduler = new CompanionScheduler({
    now, policy, events, goals, preparations,
    current: id => id === owner, atomic: fn => fn(), interests: () => [],
    profile: () => profile, changed() {}, urgent() {},
    read: async () => samples, validSource: () => hooks.valid,
    clean: (_, id) => { cleaned.push(id); return true; },
    work: async input => {
      const sample = input.materials[0];
      runs.push(input.sessionId);
      hooks.during();
      return { title: sample.title, reason: '时间有变', body: sample.text,
        usage: 20, usageMeasured: true, skipped: sample.text === '回执' };
    },
  });
  const scan = async (next: SourceSample[]) => {
    samples = next;
    scheduler.tick(owner, true);
    await scheduler.settled();
    return preparations.list(owner);
  };
  const file = (text: string, key = '评审'): SourceSample => ({ title: key, text, at: now(), key, kind: 'files' });
  return { clock, scheduler, policy, preparations, cleaned, hooks, file, scan, runs };
}

test('only an explicit no-work result opts out, without hiding later useful sources or losing the usage receipt', async t => {
  const f = fixture(t);
  assert.ok(skippedPreparation('{"skip":true}'));
  assert.ok(!skippedPreparation('{"skip":"true"}'));
  assert.ok(!skippedPreparation('{"skip":true,"title":"ambiguous"}'));
  const low = f.file('回执', '通知');
  assert.deepEqual(await f.scan([low]), []);
  assert.deepEqual(f.cleaned, f.runs);
  assert.equal(f.preparations.used(owner), 20);
  assert.equal((await f.scan([low, f.file('回执', '确认'), f.file('周三')])).length, 1);
  assert.equal(f.runs.length, 3);
  assert.equal(f.preparations.used(owner), 60);
  assert.equal(f.cleaned.length, 2);
  assert.deepEqual(await f.scan([f.file('回执')]), []);
  assert.deepEqual([...f.cleaned].sort(), [...f.runs].sort());
  await f.scheduler.close();
});

test('a real A to B to A change refreshes the visible card without renewing or reviving it', async t => {
  const f = fixture(t);
  const [first] = await f.scan([f.file('周三')]);
  f.clock.at += 1000;
  const [second] = await f.scan([f.file('周五')]);
  f.clock.at += 1000;
  const [third] = await f.scan([f.file('周三')]);
  assert.equal(first.id, second.id);
  assert.equal(first.id, third.id);
  assert.equal(third.body, first.body);
  assert.equal(third.version, 3);
  assert.equal(third.published, first.published);
  assert.equal(third.expires, first.published + 7 * day);
  assert.deepEqual(await f.scan([f.file(' 周三  ')]), [third]);
  assert.equal(f.runs.length, 3);
  f.clock.at = first.expires;
  assert.deepEqual(await f.scan([f.file('周三')]), []);
  assert.equal(f.runs.length, 3);
  assert.deepEqual([...f.cleaned].sort(), [...f.runs].sort());
  const [changed] = await f.scan([f.file('周六')]);
  assert.notEqual(changed.id, first.id);
  assert.ok(f.preparations.ignore(owner, changed.id, changed.version));
  assert.deepEqual(await f.scan([f.file('周六')]), []);
  assert.equal(f.runs.length, 4);
  await f.scheduler.close();
});

test('work is paced across scans without a daily count limit. A one-time grant never permits watching', async t => {
  const f = fixture(t);
  const tasks = (n: number) => Array.from({ length: n }, (_, i) => f.file('需准备资料', String(i)));
  f.policy.source(owner, 'files', true, '/synthetic', false);
  assert.deepEqual(await f.scan(tasks(8)), []);
  assert.equal(f.runs.length, 0);
  f.policy.source(owner, 'files', true, '/synthetic', true);
  assert.equal((await f.scan(tasks(3))).length, 3);
  assert.equal((await f.scan(tasks(12))).length, 6);
  assert.equal((await f.scan(tasks(12))).length, 9);
  assert.equal((await f.scan(tasks(12))).length, 12);
  assert.equal(f.preparations.used(owner), 240);
  f.policy.source(owner, 'files', false, '/synthetic', false);
  await f.scan(tasks(14));
  assert.equal(f.runs.length, 12);
  await f.scheduler.close();
});

test('withdrawn source bindings and files replaced during generation cannot publish stale recommendations', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-source-check-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), dir = join(root, 'source');
  mkdirSync(data);
  mkdirSync(dir);
  const file = join(dir, 'review.md');
  writeFileSync(file, '评审周三');
  const samples = await readCompanionFiles(dir, data, sourceDirectory(dir, data), () => {}, AbortSignal.timeout(3000));
  assert.equal(samples.length, 1);
  const f = fixture(t);
  f.hooks.during = () => writeFileSync(file, '评审延期至下周五');
  assert.deepEqual(await f.scan(samples), []);
  f.hooks.during = () => { f.hooks.valid = false; };
  assert.deepEqual(await f.scan([f.file('计划核对')]), []);
  assert.equal(f.runs.length, 2);
  assert.deepEqual([...f.cleaned].sort(), [...f.runs].sort());
  assert.equal(f.preparations.used(owner), 40);
  assert.equal(f.preparations.monthlyUsage(owner).reserved, 0);
  await f.scheduler.close();
});
