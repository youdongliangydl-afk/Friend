// All times are relative to the static document, not to React or the first reply.
// A single set of keyframes can run on the compositor while the renderer loads.
export function prepareLaunch(theme: string) {
  const stage = document.getElementById('friend-launch');
  if (!stage?.hidden || location.search || window !== window.top) return;
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  stage.hidden = false;
  performance.mark('friend-launch-start');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  if (reduced.matches) return;

  // cubic-bezier(1/3,0,2/3,1) is the preview's smoothstep between each pose.
  const ease = 'cubic-bezier(.33333333,0,.66666667,1)';
  function motion(element: Element, poses: [number, number][], transform: (v: number) => string) {
    const duration = poses[poses.length - 1][0];
    element.animate(poses.map(([ms, v]) => ({
      offset: ms / duration, easing: ease, transform: transform(v),
    })), { duration, fill: 'both' });
  }
  const part = (id: string) => stage.querySelector('#' + id)!;
  motion(part('cup-tilt'), [[0,-5.5],[117,7.5],[238,-2.7],[340,.7],[405,0]], v => `rotate(${v}deg)`);
  motion(part('cup-rise'), [[0,20],[109,-52],[226,12],[342,0]], v => `translateY(${v}px)`);
  motion(part('foam'), [[0,10],[134,-29],[249,10],[361,0]], v => `translateX(${v}px)`);
  part('foam').animate([
    { scale: '1 .97', offset: 0, easing: ease },
    { scale: '1 1.14', offset: 145/353, easing: ease },
    { scale: '1 .97', offset: 252/353, easing: ease },
    { scale: '1 1', offset: 1 },
  ], { duration: 353, fill: 'both' });
  motion(part('splash-small'), [[0,12],[79,7],[162,-41],[242,-15],[338,0]],
    v => `translate(${v * .42}px,${v}px)`);
  motion(part('splash-tall'), [[0,15],[105,8],[186,-57],[279,-11],[379,0]],
    v => `translate(${v * .3}px,${v}px)`);
  part('brand-word').animate({ opacity: [0, 1] }, { delay: 28, duration: 159, easing: ease, fill: 'both' });
  stage.animate({ transform: ['translateY(calc(50vh - 35px))', 'translateY(var(--launch-y))'] },
    { delay: 398, duration: 231, easing: ease, fill: 'both' });
  part('brand').animate({ transform: ['translateX(calc(50vw - 125px)) scale(2.1)', 'translateX(20px) scale(1)'] },
    { delay: 398, duration: 311, easing: ease, fill: 'both' });
  // Keep a stationary mark if the app is still loading at 780 ms. The real
  // shell replaces it at any point, with no backdrop, timer or second logo.
  const landing = stage.animate([{ color: 'var(--pi-ink)' }],
    { delay: 700, duration: 80, easing: ease, fill: 'forwards' });
  const stop = () => {
    for (const animation of stage.getAnimations({ subtree: true })) animation.cancel();
  };
  reduced.addEventListener('change', stop, { once: true });
  const detach = () => reduced.removeEventListener('change', stop);
  void landing.finished.then(detach, detach);
}

export function finishLaunch() {
  const stage = document.getElementById('friend-launch');
  if (!stage) return;
  stage.remove();
  if (!stage.hidden) performance.mark('friend-launch-finish');
}
