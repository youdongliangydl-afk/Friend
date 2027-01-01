// The clock starts on the first native show, never while the window is hidden.
export const launchTiming = { contact: 286, release: 350, rebound: 446, shrink: 480, dock: 896, duration: 960 };
const { contact, release, rebound, shrink, dock, duration } = launchTiming;
// Do not spend an entire motion phase on a single delayed display frame.
const maxFrameStep = 40;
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
  const small = stage.querySelector<SVGPathElement>('#splash-small')!;
  const tall = stage.querySelector<SVGPathElement>('#splash-tall')!;
  const ink = wordMetrics(word);
  // In the 1024-unit original the handle starts at x=118.1. Leaning the cup
  // 26.2 degrees places the foam's outer edge at (935.3, 512), on the axis.
  const handle = (512 - 118.1) / 1024;
  const rim = (935.3 - 512) / 1024;
  function landing() {
    if (stage.matches(':popover-open')) return null;
    const target = document.querySelector<SVGSVGElement>('.pi-sidebar .pa-brand svg')?.getBoundingClientRect();
    return target && target.width > 0 && target.left >= 0 ? target : null;
  }
  function pose(ms: number, rail: DOMRect | null) {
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
    const progress = ease(shrink, dock, ms);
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
    const start = (w - size * .77 - ink.width * scale) / 2;
    const fade = stage.dataset.ready && !rail ? 1 - ease(635, 857, ms) : 1;
    return [
      { transform: reduced
        ? `translate(${start + size * handle - 16.5}px,${baseY - 16.5}px) scale(${size / 33})`
        : `translate(${x - 16.5}px,${y - 16.5}px) rotate(${hit}deg) scale(${side / 33})`, opacity: fade },
      { transform: reduced
        ? `translate(${start + size * .77}px,${ty - 16.5}px) scale(${scale})`
        : `translate(${tx}px,${ty - 16.5}px) scale(${textScale})`, opacity: fade },
      // Lift both drops clear of the letter as the rim makes contact.
      { transform: `translate(${112 * tilt}px,${-9 * tilt}px)` },
      { transform: `translate(${110 * tilt}px,${-32 * tilt}px)` },
      { opacity: rail ? 1 - ease(871, duration, ms) : fade },
    ];
  }

  const parts = [cup, word, small, tall, paper];
  function paint(ms: number) {
    const rail = ms >= shrink ? landing() : null;
    const styles = pose(ms, rail);
    parts.forEach((part, i) => Object.assign(part.style, styles[i]));
    stage.style.color = ms >= dock && rail ? 'var(--pi-ink)' : '';
  }

  // Submit the complete path in one paint. Chromium can keep presenting the
  // transforms and opacity even while React or a synchronous task occupies JS.
  function animate(existing: Animation[]) {
    const rail = landing();
    const times = new Set<number>(Object.values(launchTiming));
    for (let ms = 0; ms < duration; ms += 12) times.add(ms);
    const samples = [...times].sort((a, b) => a - b).map(ms => ({ offset: ms / duration, styles: pose(ms, rail) }));
    return parts.map((part, i) => {
      const keys = samples.map(({ offset, styles }) => ({ offset, ...styles[i] }));
      const player = existing[i];
      if (!player) return part.animate(keys, { duration, fill: 'both' });
      // Keep the compositor's start time. After a long task JS may still
      // observe an earlier frame than the one already on the display.
      (player.effect as KeyframeEffect).setKeyframes(keys);
      return player;
    });
  }
  return { paint, animate };
}

let draw: ((ms: number) => void) | undefined;
let play: ((visible: boolean) => void) | undefined;
export function paintLaunch(ms: number) { draw?.(ms); }
export function playLaunch(visible = true) { play?.(visible); }

export function prepareLaunch(theme: string, onFinish?: () => void) {
  const stage = document.getElementById('friend-launch');
  if (!stage?.hidden || location.search || window !== window.top) return;
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  stage.hidden = false;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const controller = new AbortController();
  const { signal } = controller;
  let frame: number | undefined, previous: number | undefined;
  let shown = false, elapsed = 0, frames = 0, maxGap = 0, pauses = 0;
  const scene = artwork(stage, reduced.matches);
  let players: Animation[] = [];
  const cancel = () => {
    for (const player of players) player.cancel();
    players = [];
  };
  function refresh() {
    if (signal.aborted) return;
    if (players.length) scene.animate(players);
    else scene.paint(elapsed);
  }
  function end(reason: 'complete' | 'input' | 'error' | 'reduced-motion', input?: string) {
    if (signal.aborted) return;
    controller.abort();
    if (frame !== undefined) cancelAnimationFrame(frame);
    cancel();
    draw = play = undefined;
    stage!.remove();
    performance.mark('friend-launch-finish', {
      detail: { reason, input, elapsedMs: elapsed, frames, maxGapMs: maxGap, pauses },
    });
    onFinish?.();
  }
  // Never cancel the input itself. Both pointer targets and focus belong to React.
  for (const name of ['pointerdown', 'keydown', 'wheel', 'beforeinput', 'paste'])
    window.addEventListener(name, () => end('input', name), { capture: true, passive: true, signal });
  // First-run Personal opens its welcome form in the browser's top layer.
  // Keep this same inert artwork above that form without moving its focus.
  document.addEventListener('beforetoggle', event => {
    const intro = event.target;
    if (!(intro instanceof HTMLDialogElement) || !intro.classList.contains('companion-intro')) return;
    queueMicrotask(() => {
      if (signal.aborted || !intro.matches(':modal') || stage.matches(':popover-open')) return;
      stage.popover = 'manual';
      stage.showPopover();
      refresh();
    });
  }, { capture: true, signal });
  stage.addEventListener('launch-error', () => end('error'), { signal });
  stage.addEventListener('launch-ready', () => {
    if (reduced.matches) end('reduced-motion');
    else if (elapsed >= duration) end('complete');
    else if (players.length) refresh();
  }, { signal });
  reduced.addEventListener('change', () => end('reduced-motion'), { signal });
  draw = scene.paint;
  draw(0);
  window.addEventListener('resize', refresh, { signal });
  if (reduced.matches) return;
  function tick(now: number) {
    frame = undefined;
    if (!shown || document.hidden || signal.aborted) {
      previous = undefined;
      return;
    }
    if (frames === 0) performance.mark('friend-launch-start');
    frames++;
    const gap = previous === undefined ? 0 : Math.max(0, now - previous);
    previous = now;
    maxGap = Math.max(maxGap, gap);
    const next = players.length
      ? players[0].playState === 'finished' ? duration : Number(players[0].currentTime ?? elapsed)
      : elapsed + Math.min(gap, maxFrameStep);
    if (!elapsed && next > 0) performance.mark('friend-launch-motion');
    elapsed = Math.min(duration, next);
    if (!players.length || elapsed >= dock) scene.paint(elapsed);
    if (elapsed < duration) frame = requestAnimationFrame(tick);
    else if (stage!.dataset.ready) end('complete');
  }
  // The main window disables background throttling for voice. Check both
  // native and document visibility before consuming display time.
  function syncVisibility() {
    if (!shown || document.hidden) {
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
        pauses++;
      }
      frame = previous = undefined;
      for (const player of players) if (player.playState === 'running') player.pause();
    } else if (frame === undefined && elapsed < duration) {
      if (!players.length && typeof stage!.animate === 'function') players = scene.animate([]);
      else for (const player of players) if (player.playState === 'paused') player.play();
      frame = requestAnimationFrame(tick);
    }
  }
  document.addEventListener('visibilitychange', syncVisibility, { signal });
  play = visible => {
    shown = visible;
    syncVisibility();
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
