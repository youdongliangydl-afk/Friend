import assert from 'node:assert/strict';
import test from 'node:test';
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
