import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactionTiming } from '../src/pi/compaction-timing';
import { desktopDefaults, desktopPatch, desktopPrefs } from '../src/pi/preferences';

test('Auto preserves the primary model budget and custom thresholds keep overflow protection', () => {
  for (const [contextWindow, maxTokens] of [[8192, 1024], [65536, 8192], [128000, 16384]] as const) {
    assert.deepEqual(compactionTiming(contextWindow, maxTokens), {
      reserveTokens: Math.min(maxTokens, 16384),
      keepRecentTokens: Math.min(Math.floor((contextWindow - maxTokens) / 3), 20000),
    });
    assert.equal(compactionTiming(contextWindow, maxTokens, 100).reserveTokens, Math.min(maxTokens, 16384));
    for (const percent of [1, 25, 61, 69, 75]) {
      const { reserveTokens } = compactionTiming(contextWindow, maxTokens, percent);
      assert.equal(contextWindow - reserveTokens + 1, Math.ceil(contextWindow * percent / 100));
    }
  }
  assert.deepEqual(compactionTiming(32768, 4096, 75), { reserveTokens: 8193, keepRecentTokens: 4915 });
  assert.deepEqual(compactionTiming(131072, 4096, 75), { reserveTokens: 32769, keepRecentTokens: 19660 });
  assert.deepEqual(compactionTiming(65536, 20000, 80), { reserveTokens: 16384, keepRecentTokens: 10485 });
});

test('the former early switch migrates without overriding a newer threshold or clearing the chosen profile', () => {
  assert.equal(desktopDefaults.compactionThreshold, 'auto');
  assert.equal(desktopPrefs({ desktop: {} }).compactionThreshold, 'auto');
  for (const old of [false, true]) {
    const desktop = { earlyAutoCompaction: old, compressionProfileId: 'chosen' };
    const expected = old ? 75 : 'auto';
    assert.deepEqual(desktopPatch(desktop), { compactionThreshold: expected, compressionProfileId: 'chosen' });
    assert.equal(desktopPrefs({ desktop }).compactionThreshold, expected);
    assert.equal('earlyAutoCompaction' in desktopPrefs({ desktop }), false);
    for (const mixed of [{ compactionThreshold: 69, ...desktop }, { ...desktop, compactionThreshold: 69 }]) {
      assert.equal(desktopPrefs({ desktop: mixed }).compactionThreshold, 69);
      assert.deepEqual(desktopPatch(mixed), { compactionThreshold: 69, compressionProfileId: 'chosen' });
    }
  }
  assert.throws(() => desktopPatch({ earlyAutoCompaction: 'yes' }), /桌面偏好选项无效/);
  for (const compactionThreshold of ['auto', 1, 69, 100]) {
    assert.deepEqual(desktopPatch({ compactionThreshold }), { compactionThreshold });
  }
  for (const compactionThreshold of [0, 101, -1, '69', 3.5, true, null, NaN, Infinity]) {
    assert.throws(() => desktopPatch({ compactionThreshold }), /自动压缩阈值/);
  }
});
