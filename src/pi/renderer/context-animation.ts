import { drawContextAurora } from './context-aurora';
import { CompressionTracker, type contextMotion } from './context-motion';

type Reading = ReturnType<typeof contextMotion> & { fraction?: number; hot: boolean };

// One tiny surface per visible composer. Paint outside React so a moving highlight
// never reconciles messages, controls or the accessible value of the meter.
export function animateContext(canvas: HTMLCanvasElement) {
  const c = canvas.getContext('2d');
  const button = canvas.parentElement!;
  if (!c) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;
  const tracker = new CompressionTracker();
  let reading: Reading | undefined;
  let visible = false;
  let focused = document.hasFocus();
  let still: { fraction?: number; hot: number; dark: boolean; pixels: number } | undefined;
  const canAnimate = () => visible && !document.hidden && focused && !reduce.matches;
  let transition: { at: number; from: number } | undefined;
  let frame = 0;
  let timer = 0;
  let heat = 0;
  let last = 0;

  const clearFrames = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = timer = 0;
  };
  function settle() {
    if (!transition) return;
    transition = undefined;
    delete button.dataset.compressing;
  }

  const paint = (now: number) => {
    if (!visible || document.hidden || !reading) return;
    const pixels = Math.round(48 * Math.min(3, Math.max(2, window.devicePixelRatio || 1)));
    if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
    const { fraction, hot, working } = reading;
    const reduced = !canAnimate();
    const dark = root.dataset.appearancePeriod === 'dark';
    if (reduced || (transition && now - transition.at >= 860)) settle();
    const progress = transition ? Math.max(0, (now - transition.at) / 860) : 0;
    const shown = transition && fraction !== undefined
      ? fraction + (transition.from - fraction) * (1 - progress) ** 3
      : fraction;
    const target = focused && hot ? 1 : 0;
    if (reduced) {
      // This frame has no comet or time-dependent paint. Session traffic,
      // resize notifications and repeated focus events can reuse it.
      if (still && still.fraction === shown && still.hot === target && still.dark === dark && still.pixels === pixels) return;
      still = { fraction: shown, hot: target, dark, pixels };
    } else still = undefined;
    if (reduced || !last) heat = target;
    else heat += (target - heat) * (1 - Math.exp(-Math.max(0, now - last) / 55));
    if (Math.abs(target - heat) < .01) heat = target;
    last = now;
    c.clearRect(0, 0, pixels, pixels);
    c.save();
    c.translate(pixels / 2, pixels / 2);
    c.scale(pixels / 48, pixels / 48);
    drawContextAurora(c, {
      t: now / 1000, dark,
      fraction: shown, hot: heat, working, pulse: progress, reduced,
    });
    c.restore();
    if (!canvas.hasAttribute('data-painted')) canvas.dataset.painted = '';
    if (reduced) return;
    if ((working && fraction) || transition || heat !== target) frame = requestAnimationFrame(paint);
    else if (fraction) timer = window.setTimeout(() => { frame = requestAnimationFrame(paint); }, 38);
  };

  function redraw() {
    clearFrames();
    if (!canAnimate()) {
      settle();
      tracker.cancelPending();
      last = 0;
    }
    paint(performance.now());
  }
  function onFocus() {
    focused = true;
    redraw();
  }
  function onBlur() {
    focused = false;
    redraw();
  }
  const observer = new IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting;
    redraw();
  });
  observer.observe(button);
  const theme = new MutationObserver(redraw);
  theme.observe(root, { attributes: true, attributeFilter: ['data-appearance-period'] });
  reduce.addEventListener('change', redraw);
  document.addEventListener('visibilitychange', redraw);
  window.addEventListener('resize', redraw);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);

  return {
    update(next: Reading) {
      const from = tracker.update(next, next.fraction);
      if (next.identity !== reading?.identity || next.fraction !== reading?.fraction || next.failed ||
          next.compactedAt !== reading?.compactedAt) settle();
      if (from !== undefined && canAnimate()) {
        transition = { at: performance.now(), from };
        button.dataset.compressing = 'true';
      }
      reading = next;
      redraw();
    },
    dispose() {
      clearFrames();
      settle();
      reading = undefined;
      observer.disconnect();
      theme.disconnect();
      reduce.removeEventListener('change', redraw);
      document.removeEventListener('visibilitychange', redraw);
      window.removeEventListener('resize', redraw);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    },
  };
}
