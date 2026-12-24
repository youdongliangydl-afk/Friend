import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionTiming } from '../src/pi/compaction-timing';
import { desktopDefaults, desktopPatch, desktopPrefs } from '../src/pi/preferences';

test('early auto-compaction raises the reserve and trims recent context', () => {
  const normal = compactionTiming(32768, 4096);
  assert.deepEqual(normal, { reserveTokens: 4096, keepRecentTokens: 9557 });
  assert.deepEqual(compactionTiming(32768, 4096, true), {
    reserveTokens: 8192,
    keepRecentTokens: 4915,
  });
  assert.deepEqual(compactionTiming(16384, 1024, true), {
    reserveTokens: 4096,
    keepRecentTokens: 2457,
  });
  assert.deepEqual(compactionTiming(131072, 4096, true), {
    reserveTokens: 32768,
    keepRecentTokens: 19660,
  });
  // When the original reserve is already above 25%, early mode does not lower it.
  assert.deepEqual(compactionTiming(65536, 20000, true), {
    reserveTokens: 16384,
    keepRecentTokens: 9830,
  });
  // The default calculation must remain exactly the previous formula.
  for (const [contextWindow, maxTokens] of [[8192, 1024], [65536, 8192], [128000, 16384]] as const) {
    assert.deepEqual(compactionTiming(contextWindow, maxTokens), {
      reserveTokens: Math.min(maxTokens, 16384),
      keepRecentTokens: Math.min(Math.floor((contextWindow - maxTokens) / 3), 20000),
    });
  }
});

test('the early auto-compaction preference defaults off and is validated', () => {
  assert.equal(desktopDefaults.earlyAutoCompaction, false);
  assert.equal(desktopPrefs({ desktop: {} }).earlyAutoCompaction, false);
  assert.deepEqual(desktopPatch({ earlyAutoCompaction: true }), { earlyAutoCompaction: true });
  assert.throws(() => desktopPatch({ earlyAutoCompaction: 'yes' }), /桌面偏好选项无效/);
  assert.equal(desktopPrefs({ desktop: { earlyAutoCompaction: true } }).earlyAutoCompaction, true);
});
