import { memo, useLayoutEffect, useState } from 'react';
import { callClock, watchCallClock } from './voice-clock';

// Each view subscribes only while its time is visible. An elapsed second
// must not re-render the conversation, decision card or audio controls.
export const VoiceClock = memo(function VoiceClock({startedAt}:{startedAt:number}) {
  const [seconds,setSeconds] = useState(() => startedAt ? callClock(startedAt,Date.now()).seconds : 0);
  useLayoutEffect(() => {
    if (startedAt) return watchCallClock(startedAt,setSeconds);
    setSeconds(0);
  },[startedAt]);
  const minutes = String(Math.floor(seconds/60)).padStart(2,'0');
  return <time>{minutes+':'+String(seconds%60).padStart(2,'0')}</time>;
});
