/** All visible timers advance on the call's second boundary, even if the
 * second view was opened mid-utterance or its renderer was briefly asleep. */
export function callClock(startedAt: number, now: number) {
  const elapsed = Math.max(0, now - startedAt);
  return {seconds: Math.floor(elapsed / 1000), delay: 1000 - elapsed % 1000};
}

export function watchCallClock(startedAt: number, update: (seconds: number) => void) {
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    const {seconds, delay} = callClock(startedAt, Date.now());
    timer = setTimeout(tick, delay);
    update(seconds);
  };
  tick();
  return () => clearTimeout(timer);
}
