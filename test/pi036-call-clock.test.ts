import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { callClock } from '../src/pi/renderer/voice-clock';

test('036-V observing the call late or after a stall preserves the shared second boundary', () => {
  const start=1798779401667;
  for(const offset of [0,1,123,987,999]) {
    const now=start+15000+offset;
    const tick=callClock(start,now);
    assert.equal(tick.seconds,15);
    assert.equal(now+tick.delay,start+16000);
    assert.equal(callClock(start,now+tick.delay).seconds,16);
  }
  assert.deepEqual(callClock(start,start-2),{seconds:0,delay:1000});
  assert.deepEqual(callClock(start,start+62_631),{seconds:62,delay:369});
});
