// The main process starts this clock when the window is shown, not while hidden.
export const launchTiming = { contact: 260, rebound: 405, shrink: 440, dock: 890, duration: 960 };
const { contact, rebound, shrink, dock, duration } = launchTiming;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
function ease(start: number, end: number, time: number) {
  const t = Math.min(1, Math.max(0, (time - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

function artwork(stage: HTMLElement) {
  const left = stage.querySelector<SVGSVGElement>('#cup-left')!;
  const right = stage.querySelector<SVGSVGElement>('#cup-right')!;
  const word = stage.querySelector<HTMLElement>('#brand-word')!;
  const paper = stage.querySelector<HTMLElement>('#launch-paper')!;
  const small = stage.querySelector('#splash-small')!;
  const tall = stage.querySelector('#splash-tall')!;
  const cup = (element: SVGSVGElement, x: number, y: number, size: number, direction: number) => {
    element.style.transform = `translate(${x - 16.5}px,${y - 16.5}px) scale(${direction * size / 33},${size / 33})`;
  };
  return (ms: number) => {
    const w = innerWidth, h = innerHeight;
    // offsetWidth is unscaled, even after the preceding frame's transform.
    const wordWidth = word.offsetWidth || 73;
    const size = Math.min(.435 * w, .57 * h);
    const scale = Math.min(.58 * w, 1.06 * h) / wordWidth;
    const gap = Math.max(.057 * h, .665 * h - size * .72 - scale * 21);
    const top = (h - size * .72 - gap - scale * 21) / 2;
    const cy = top + .352 * size;
    const labelY = top + .72 * size + gap + 10.5 * scale;
    // Measured from the masthead SVG: handle at 118, outer rim at 897 of 1024.
    // Hold the two mirrored rims together before recoiling. No scaling until then.
    const hit = ease(30, contact, ms);
    const bounce = ease(315, rebound, ms);
    const offset = mix(w * .412 - size * .384, size * .3754, hit) + size * .066 * bounce;
    // Sweep the drops upward at impact so their tips never form a bridge.
    const splash = ease(176, contact, ms) - ease(310, rebound, ms);
    small.setAttribute('transform', `translate(${22 * splash} ${-30 * splash})`);
    tall.setAttribute('transform', `translate(${8 * splash} ${-26 * splash})`);
    const lift = Math.sin(hit * Math.PI) * size * .047 - (hit - bounce) * size * .013;
    const progress = ease(shrink, dock, ms);
    const target = ms > shrink && !stage.matches(':popover-open')
      ? document.querySelector<SVGSVGElement>('.pi-sidebar .pa-brand svg')?.getBoundingClientRect() : null;
    const hasDock = !!target && target.width > 0 && target.left >= 0;
    // Keep the whole composition centred as the layout changes from two
    // cups above the word to a single cup beside it. The flight trails the
    // initial shrink so the handle never crosses the left edge.
    const flight = ease(525, dock, ms);
    const clear = ease(.02, .66, progress);
    const cx = mix(w / 2, hasDock ? target.left + (40 + wordWidth) / 2 : w / 2, flight);
    const cyShift = hasDock ? (target.top + target.height / 2 - h / 2) * flight : 0;
    const side = mix(size, 33, progress);
    const textScale = mix(scale, 1, progress);
    const tx = cx - wordWidth * textScale / 2 + 20 * side / 33 * clear;
    const ty = mix(labelY - (hit - bounce) * .018 * h, h / 2, progress) + cyShift;
    const x = mix(cx - offset * side / size, tx - 23.5 * side / 33, clear);
    const y = mix(cy - lift, h / 2, progress) + cyShift - 28 * progress * (1 - ease(.67, 1, progress));
    const merge = ease(483, 686, ms);
    const otherSide = side * (1 - merge);
    cup(left, x, y, side, 1);
    cup(right, mix(cx + offset * side / size, x + .39 * (side + otherSide), merge), y, otherSide, -1);
    word.style.transform = `translate(${tx}px,${ty - 16.5}px) scale(${textScale})`;
    right.style.opacity = String(1 - ease(570, 686, ms));
    const fade = stage.dataset.ready && !hasDock ? 1 - ease(590, 810, ms) : 1;
    left.style.opacity = word.style.opacity = String(fade);
    // Reveal navigation only once the mark is inside its own header row.
    paper.style.opacity = String(hasDock ? 1 - ease(863, 954, ms) : fade);
    stage.style.color = ms >= dock && hasDock ? 'var(--pi-ink)' : '';
  };
}

let draw: ((ms: number) => void) | undefined;
let play: (() => void) | undefined;
export function paintLaunch(ms: number) { draw?.(ms); }
export function playLaunch() { play?.(); }

export function prepareLaunch(theme: string) {
  const stage = document.getElementById('friend-launch');
  if (!stage?.hidden || location.search || window !== window.top) return;
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  stage.hidden = false;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const controller = new AbortController();
  const { signal } = controller;
  let frame = 0, elapsed = 0;
  function end() {
    if (signal.aborted) return;
    controller.abort();
    cancelAnimationFrame(frame);
    draw = play = undefined;
    stage!.remove();
    performance.mark('friend-launch-finish');
  }
  // Never cancel the input itself. Both pointer targets and focus belong to React.
  for (const name of ['pointerdown', 'keydown', 'wheel', 'beforeinput', 'paste'])
    window.addEventListener(name, end, { capture: true, passive: true, signal });
  // First-run Personal opens its welcome form in the browser's top layer.
  // Keep this same inert artwork above that form without moving its focus.
  document.addEventListener('beforetoggle', event => {
    const intro = event.target;
    if (!(intro instanceof HTMLDialogElement) || !intro.classList.contains('companion-intro')) return;
    queueMicrotask(() => {
      if (signal.aborted || !intro.matches(':modal') || stage.matches(':popover-open')) return;
      stage.popover = 'manual';
      stage.showPopover();
    });
  }, { capture: true, signal });
  stage.addEventListener('launch-error', end, { signal });
  stage.addEventListener('launch-ready', () => {
    if (reduced.matches || elapsed >= duration) end();
  }, { signal });
  reduced.addEventListener('change', end, { signal });
  draw = artwork(stage);
  draw(0);
  window.addEventListener('resize', () => draw?.(elapsed), { signal });
  if (reduced.matches) return;
  play = () => {
    play = undefined;
    frame = requestAnimationFrame(start => {
      performance.mark('friend-launch-start');
      const tick = (now: number) => {
        elapsed = Math.min(duration, now - start);
        draw?.(elapsed);
        if (elapsed < duration) frame = requestAnimationFrame(tick);
        else if (stage.dataset.ready) end();
      };
      tick(start);
    });
  };
}

// The preloader and React run in separate JS worlds. Only the cold document
// owns a mark and its listeners. Neither readiness nor an error waits on IPC.
export function finishLaunch(error = false) {
  const stage = document.getElementById('friend-launch');
  if (!stage) return;
  if (stage.hidden) return stage.remove();
  if (!stage.dataset.ready) performance.mark('friend-launch-ready');
  stage.dataset.ready = 'true';
  stage.dispatchEvent(new Event(error ? 'launch-error' : 'launch-ready'));
}
