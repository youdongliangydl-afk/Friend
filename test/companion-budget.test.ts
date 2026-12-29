import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import { budgetResetAt, millions, parseMillions, proactivePlan, remainingTokens } from '../src/pi/companion-budget';

test('budget input preserves integer token precision and rejects unsafe or incomplete values', () => {
  assert.equal(parseMillions('10'), 10_000_000);
  assert.equal(parseMillions('.1'), 100_000);
  assert.equal(parseMillions('0'), 0);
  for (const amount of [1, 7_001, 3_200_000, 9_999_999, Number.MAX_SAFE_INTEGER])
    assert.equal(parseMillions(millions(amount)), amount);
  for (const invalid of ['0.0000001', '-1', 'NaN', '1e7', '.', '', 'Infinity', ' ', '9007199254.740992'])
    assert.equal(parseMillions(invalid), undefined);
  assert.equal(remainingTokens(10_000_000, {used: 3_200_000}), 6_800_000);
  assert.equal(remainingTokens(100, {used: 40, reserved: 40}), 20);
  assert.equal(remainingTokens(100, {used: 112}), 0);
  assert.equal(remainingTokens(undefined, {used: 112}), Infinity);
});

test('lower remaining balance stretches scans, higher relevance increases per-item allowance within the monthly cap', () => {
  const at = new Date(2028,1,1).getTime();
  const low = proactivePlan(at, 100_000);
  const high = proactivePlan(at, 10_000_000);
  const urgent = proactivePlan(at, 100_000, 100);
  assert.ok(low.nextScan > high.nextScan && low.nextScan > urgent.nextScan);
  assert.ok(low.batch < high.batch);
  assert.ok(low.estimate < urgent.estimate && urgent.estimate <= 100_000);
  assert.equal(proactivePlan(at, 30, 100).estimate, 30);
  const march = new Date(2028,2,1).getTime();
  assert.equal(proactivePlan(at, 0).nextScan, march);
  assert.equal(proactivePlan(march - 1, 100_000).nextScan, march);
  assert.equal(budgetResetAt(march), new Date(2028,3,1).getTime());
});

test('Personal settings persist limits in integer tokens, reject stale edits and present the actual account', async t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-monthly-budget-settings-'));
  const host = new PiHost(root, '', {
    get: () => ({profiles: [], permission: 'ask', defaultMode: 'followUp', webProvider: '', webConfigured: false}),
    model: () => assert.fail('Changing the budget must not invoke a model'),
    web: () => assert.fail('Changing the budget must not invoke search'),
  }, () => {});
  const owner = host.create({kind: 'assistant'}).id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => false, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => undefined,
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, {recursive: true, force: true});
  });
  const read = () => service.command({owner,command: {op:'view'}});
  const change = (revision: number, monthlyLimit?: number) => service.command({
    owner, revision, command: {op:'update', patch:{monthlyLimit}},
  });
  const initial = await read();
  const saved = await change(initial.revision, parseMillions('10'));
  assert.equal(saved.prefs.monthlyLimit, 10_000_000);
  assert.equal(saved.prefs.proactive, false);
  await assert.rejects(change(initial.revision, undefined), /刷新后重试/);
  const lease = service.preparations.claim(owner,{
    id:randomUUID(),sessionId:randomUUID(),kind:'files',key:'synthetic',trigger:'owner',grant:'stub',
    fingerprint:'synthetic',estimate:3_800_000,monthlyLimit:saved.prefs.monthlyLimit,
  });
  assert.ok(lease);
  const pending = await read();
  assert.equal(pending.reserved, 3_800_000);
  assert.equal(pending.used, 0);
  service.preparations.finish(lease,{used:3_200_000});
  const settled = await read();
  assert.equal(settled.used, 3_200_000);
  assert.equal(settled.reserved, 0);
  assert.equal(remainingTokens(settled.prefs.monthlyLimit, settled),6_800_000);
  const larger = await change(settled.revision, parseMillions('16'));
  assert.equal(remainingTokens(larger.prefs.monthlyLimit, larger),12_800_000);
  const lower = await change(larger.revision, parseMillions('2'));
  assert.equal(remainingTokens(lower.prefs.monthlyLimit, lower),0);
  const unlimited = await change(lower.revision);
  assert.equal(unlimited.prefs.monthlyLimit, undefined);
  assert.equal(unlimited.used,3_200_000);
});
