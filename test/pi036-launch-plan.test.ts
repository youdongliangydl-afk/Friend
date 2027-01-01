import assert from 'node:assert/strict';
import test from 'node:test';
import { launchPose, nativeLaunchPlan, type NativeLaunchOptions } from '../src/pi/launch-plan';

// The unscaled 27 px, 670-weight Core Text outline. Its F and d bearings
// differ from the rounded layout width, as does the browser's text ink.
const ink = { width: 73, left: 1.6407394409179688, right: 72.29137915903993 };
const rail = { left: 21.5, top: 67.25, width: 33, height: 33 };
const base: NativeLaunchOptions = {
  width: 1312, height: 880, dpr: 2, zoom: 1, dark: false, ready: true, ink, rail,
};

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);
}

function readPlan(options: NativeLaunchOptions) {
  const { width, height, dpr, dark, ready, rail } = options;
  const { frames, ...header } = JSON.parse(nativeLaunchPlan(options)) as { frames: number[][] };
  assert.deepEqual(header, { width, height, dpr, dark, ready, rail: !!rail });
  const times = [...Array.from({ length: 81 }, (_, i) => i * 12), 286, 350, 446, 896].sort((a, b) => a - b);
  assert.deepEqual(frames.map(row => row[0]), times);
  for (const row of frames) assert.ok(row.length === 14 && row.every(Number.isFinite));
  return { frames, at: (ms: number) => frames[times.indexOf(ms)] };
}

for (const [width, height, dpr, zoom] of [
  [1312, 880, 2, 1], [720, 544, 1, 1], [1830, 590, 2, 1],
  [1312, 880, 2, 1.25], [723, 551, 1, 1.25], [1512, 982, 2, .8],
]) {
  test(`native launch ${width}×${height} @${dpr} zoom ${zoom} follows the CSS path in window points`, () => {
    const options = { ...base, width, height, dpr, zoom, dark: zoom > 1 };
    const { at, frames } = readPlan(options);
    const css = { ...options, width: width / zoom, height: height / zoom, dpr: dpr * zoom };
    for (const [ms, x, y, hit, side, tx, ty, scale, sx, sy, lx, ly, alpha, paper] of frames) {
      const pose = launchPose(ms, css);
      const points = [pose.x, pose.y, pose.side, pose.tx, pose.ty, pose.textScale];
      [x, y, side, tx, ty, scale].forEach((v, i) => near(v, points[i] * zoom));
      // SVG local coordinates, degrees and opacity do not scale with the display.
      [hit, sx, sy, lx, ly, alpha, paper].forEach((v, i) =>
        near(v, [pose.hit, pose.smallX, pose.smallY, pose.tallX, pose.tallY, pose.fade, pose.paper][i]));
    }

    const first = at(0), contact = at(286), rebound = at(446), shrink = at(480), dock = at(896), end = at(960);
    near(first[1] + first[4] * (118.1 - 512) / 1024, 2 * zoom);
    near(first[5] + first[7] * ink.right, width - 2 * zoom);
    near(first[4], Math.min(.435 * width, .57 * height) * 2 / 3);
    near(first[7] * ink.width, Math.min(.58 * width, 1.06 * height) * 2 / 3);
    near(contact[1] + contact[4] * (935.3 - 512) / 1024, width / 2);
    near(contact[2], height / 2);
    near(contact[5] + contact[7] * ink.left, width / 2 + .125 / dpr);
    near(contact[3], 26.2);
    assert.deepEqual(contact.slice(1), at(350).slice(1));
    assert.deepEqual(contact.slice(8, 12), [112, -9, 110, -32]);
    near(rebound[3], -2.8);
    assert.ok(rebound[1] < contact[1] && rebound[5] > contact[5]);
    near(shrink[4], first[4]);
    near(shrink[7], first[7]);
    assert.ok(shrink[4] > at(684)[4] && at(684)[4] > dock[4]);
    near(dock[1], (rail.left + rail.width / 2) * zoom);
    near(dock[2], (rail.top + rail.height / 2) * zoom);
    near(dock[4], rail.width * zoom);
    near(dock[5], (rail.left + rail.width + 7) * zoom);
    near(dock[6], dock[2]);
    near(dock[7], zoom);
    assert.deepEqual(dock.slice(1, 13), end.slice(1, 13));
    assert.ok(at(864)[13] === 1 && dock[13] < 1 && dock[13] > 0);
    assert.deepEqual(end.slice(12), [1, 0]);
  });
}

test('without a sidebar, readiness fades both layers together and waiting preserves the centred brand', () => {
  const zoom = 1.25;
  const waiting = readPlan({ ...base, zoom, ready: false, rail: null });
  const welcome = readPlan({ ...base, zoom, ready: true, rail: null });
  for (const row of waiting.frames) {
    assert.deepEqual(row.slice(12), [1, 1]);
    const frame = welcome.at(row[0]);
    assert.deepEqual(frame.slice(1, 12), row.slice(1, 12));
    assert.equal(frame[12], frame[13]);
  }
  assert.equal(welcome.at(624)[12], 1);
  assert.ok(welcome.at(744)[12] > 0 && welcome.at(744)[12] < 1);
  assert.equal(welcome.at(864)[12], 0);
  const end = waiting.at(960);
  near(end[2], base.height / 2);
  near(end[6], base.height / 2);
  near((end[1] - 16.5 * zoom + end[5] + ink.width * zoom) / 2, base.width / 2);
});
