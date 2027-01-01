// Both players sample the same CSS-pixel path, including exact impact and dock times.
export const launchTiming = { contact: 286, release: 350, rebound: 446, shrink: 480, dock: 896, duration: 960 };
const { contact, release, rebound, shrink, dock, duration } = launchTiming;

export type LaunchInk = { width: number; left: number; right: number };
export type LaunchRail = { left: number; top: number; width: number; height: number };
type LaunchLayout = {
  width: number; height: number; dpr: number;
  ink: LaunchInk; ready: boolean; rail: LaunchRail | null;
};
export type NativeLaunchOptions = LaunchLayout & { zoom: number; dark: boolean };

const times = new Set<number>(Object.values(launchTiming));
for (let ms = 0; ms < duration; ms += 12) times.add(ms);
export const launchSampleTimes: readonly number[] = [...times].sort((a, b) => a - b);

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const unit = (a: number, b: number, ms: number) => Math.min(1, Math.max(0, (ms - a) / (b - a)));
function ease(start: number, end: number, time: number) {
  const t = unit(start, end, time);
  return t * t * (3 - 2 * t);
}

// In the 1024-unit original the handle starts at x=118.1. Leaning the cup
// 26.2 degrees places the foam's outer edge at (935.3, 512), on the axis.
const handle = (512 - 118.1) / 1024;
const rim = (935.3 - 512) / 1024;

export function launchPose(ms: number, layout: LaunchLayout, reduced = false) {
  const { width: w, height: h, dpr, ink, rail, ready } = layout;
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
  const fEdge = centre + .125 / dpr;
  const labelX = mix(w - edge - ink.right * scale, fEdge - ink.left * scale, approach) + kick / 2 * recoil;
  const x = mix(cupX, endX + landingSize / 2, progress);
  const tx = mix(labelX, endX + landingSize + 7, progress);
  // Centre the ink, including the handle and the dot over i. In the
  // upright logo the body is 4.76 SVG units below its rotation centre.
  const y = mix(baseY - size * (4.76 / 1024) * (1 - tilt), endY, progress);
  const ty = mix(baseY + .3 * scale, endY, progress);
  const start = (w - size * .77 - ink.width * scale) / 2;
  const fade = ready && !rail ? 1 - ease(635, 857, ms) : 1;
  return {
    x: reduced ? start + size * handle : x, y: reduced ? baseY : y,
    hit: reduced ? 0 : hit, side: reduced ? size : side,
    tx: reduced ? start + size * .77 : tx, ty, textScale: reduced ? scale : textScale,
    // The droplets move within the cup's 1024-unit SVG, not the viewport.
    smallX: 112 * tilt, smallY: -9 * tilt, tallX: 110 * tilt, tallY: -32 * tilt,
    fade, paper: rail ? 1 - ease(871, duration, ms) : fade,
  };
}

export function nativeLaunchPlan(options: NativeLaunchOptions): string {
  const { width, height, dpr, zoom, dark, ink, ready, rail } = options;
  // AppKit reports points. The measured sidebar and the unscaled font use CSS pixels.
  const layout = { width: width / zoom, height: height / zoom, dpr: dpr * zoom, ink, ready, rail };
  const frames = launchSampleTimes.map(ms => {
    const p = launchPose(ms, layout);
    return [
      ms, p.x * zoom, p.y * zoom, p.hit, p.side * zoom,
      p.tx * zoom, p.ty * zoom, p.textScale * zoom,
      p.smallX, p.smallY, p.tallX, p.tallY, p.fade, p.paper,
    ];
  });
  return JSON.stringify({ width, height, dpr, dark, ready, rail: !!rail, frames });
}
