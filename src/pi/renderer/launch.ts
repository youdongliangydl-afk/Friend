// The clock starts on the first native show, never while the window is hidden.
export const launchTiming = { contact: 286, release: 350, rebound: 446, shrink: 480, dock: 896, duration: 960 };
const { contact, release, rebound, shrink, dock, duration } = launchTiming;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const unit = (a: number, b: number, ms: number) => Math.min(1, Math.max(0, (ms - a) / (b - a)));
function ease(start: number, end: number, time: number) {
  const t = unit(start, end, time);
  return t * t * (3 - 2 * t);
}

// Use the real F and d bearings, not the text node's advance width. The word
// has its own inline typography so this also works before renderer.css loads.
function wordMetrics(word: HTMLElement) {
  const style = getComputedStyle(word);
  const context = document.createElement('canvas').getContext('2d')!;
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  context.letterSpacing = style.letterSpacing;
  const ink = context.measureText(word.textContent!);
  return { width: word.offsetWidth || 73, left: -ink.actualBoundingBoxLeft, right: ink.actualBoundingBoxRight };
}

function artwork(stage: HTMLElement, reduced: boolean) {
  const cup = stage.querySelector<SVGSVGElement>('#cup-left')!;
  const word = stage.querySelector<HTMLElement>('#brand-word')!;
  const paper = stage.querySelector<HTMLElement>('#launch-paper')!;
  const small = stage.querySelector('#splash-small')!;
  const tall = stage.querySelector('#splash-tall')!;
  const ink = wordMetrics(word);
  // In the 1024-unit original the handle starts at x=118.1. Leaning the cup
  // 26.2 degrees places the foam's outer edge at (935.3, 512), on the axis.
  const handle = (512 - 118.1) / 1024;
  const rim = (935.3 - 512) / 1024;
  let flyToRail: boolean | undefined;
  return (ms: number) => {
    const w = innerWidth, h = innerHeight;
    const edge = 2;
    // Two thirds of each original linear dimension. Leave room for the
    // recoil as well as the entire word on the right of the collision point.
    const size = Math.min(.435 * w, .57 * h) * 2 / 3;
    const kick = Math.min(24, size * .08);
    const scale = Math.min(
      Math.min(.58 * w, 1.06 * h) * 2 / 3 / ink.width,
      (w / 2 - edge - kick / 2) / (ink.right - ink.left),
    );
    const t = unit(0, contact, ms);
    const approach = t * t * (2 - t);
    const recoil = ease(release, rebound, ms);
    const tilt = ease(84, contact, ms) - recoil;
    const hit = 26.2 * tilt - 2.8 * (recoil - ease(rebound, 532, ms));
    // Lift the two small drops clear of the letter as the rim makes contact.
    small.setAttribute('transform', `translate(${112 * tilt} ${-9 * tilt})`);
    tall.setAttribute('transform', `translate(${110 * tilt} ${-32 * tilt})`);

    const progress = ease(shrink, dock, ms);
    const target = ms >= shrink && !stage.matches(':popover-open')
      ? document.querySelector<SVGSVGElement>('.pi-sidebar .pa-brand svg')?.getBoundingClientRect() : null;
    if (ms >= shrink && flyToRail === undefined) flyToRail = !!target && target.width > 0 && target.left >= 0;
    const rail = flyToRail && target && target.width > 0 && target.left >= 0 ? target : null;
    const centre = w / 2;
    const baseY = h / 2;
    const endY = rail ? rail.top + rail.height / 2 : baseY;
    const endX = rail ? rail.left : centre - (40 + ink.width) / 2;
    const landingSize = rail?.width ?? 33;
    const side = mix(size, landingSize, progress);
    const textScale = mix(scale, 1, progress);
    const cupX = mix(edge + size * handle, centre - size * rim, approach) - kick * recoil;
    // Keep the antialiased F edge on its own side of the contact pixel.
    const fEdge = centre + .125 / devicePixelRatio;
    const labelX = mix(w - edge - ink.right * scale, fEdge - ink.left * scale, approach) + kick / 2 * recoil;
    const x = mix(cupX, endX + landingSize / 2, progress);
    const tx = mix(labelX, endX + landingSize + 7, progress);
    // Centre the ink, including the handle and the dot over i. In the
    // upright logo the body is 4.76 SVG units below its rotation centre.
    const y = mix(baseY - size * (4.76 / 1024) * (1 - tilt), endY, progress);
    const ty = mix(baseY + .3 * scale, endY, progress);
    if (reduced) {
      // A centred still mark, without two disconnected pieces at the edges.
      const start = (w - size * .77 - ink.width * scale) / 2;
      cup.style.transform = `translate(${start + size * handle - 16.5}px,${baseY - 16.5}px) scale(${size / 33})`;
      word.style.transform = `translate(${start + size * .77}px,${ty - 16.5}px) scale(${scale})`;
      return;
    }
    cup.style.transform = `translate(${x - 16.5}px,${y - 16.5}px) rotate(${hit}deg) scale(${side / 33})`;
    word.style.transform = `translate(${tx}px,${ty - 16.5}px) scale(${textScale})`;
    const fade = stage.dataset.ready && !rail ? 1 - ease(635, 857, ms) : 1;
    cup.style.opacity = word.style.opacity = String(fade);
    paper.style.opacity = String(rail ? 1 - ease(871, duration, ms) : fade);
    stage.style.color = ms >= dock && rail ? 'var(--pi-ink)' : '';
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
  draw = artwork(stage, reduced.matches);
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
