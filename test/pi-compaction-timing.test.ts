import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionTiming } from '../src/pi/compaction-timing';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';

test('Pi first crosses the threshold at exactly ceil(window * 80%) even on small windows', () => {
  for (const [window, output] of [[8192,4096],[32768,4096],[1000000,32768],[10001,512]]) {
    const {reserveTokens,keepRecentTokens} = compactionTiming(window,output);
    assert.equal(window-reserveTokens+1,Math.ceil(window*.8));
    assert.ok(keepRecentTokens>0 && keepRecentTokens<=20000);
  }
});

test('retired threshold and model preferences cannot override runtime policy', () => {
  for (const compactionThreshold of [1,69,100,'auto',false,undefined]) {
    const desktop = {showUsage:true,earlyAutoCompaction:true,compressionProfileId:'other',compactionThreshold};
    assert.deepEqual(desktopPatch(desktop),{showUsage:true});
    for (const key of ['earlyAutoCompaction','compressionProfileId','compactionThreshold']) assert.ok(!(key in desktopPrefs({desktop})));
  }
});
