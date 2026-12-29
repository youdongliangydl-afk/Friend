import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { drawContextAurora } from '../src/pi/renderer/context-aurora';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('aurora, comet and ripple respect the same measured arc and reduced motion', async t => {
  const bundle = await build({
    entryPoints: ['src/pi/renderer/context-aurora.ts'], bundle: true, write: false, format: 'iife',
    globalName: 'aurora', target: 'chrome138',
  });
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const results = await page.evaluate(() => {
    const draw: typeof drawContextAurora = Reflect.get(window, 'aurora').drawContextAurora;
    const scale = 4, size = scale * 48;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const c = canvas.getContext('2d', { willReadFrequently: true })!;
    const results = [];
    for (const dark of [false, true]) {
      const { frame, different } = {
        frame(fraction: number | undefined, changes: Partial<Parameters<typeof draw>[1]> = {}) {
          c.clearRect(0, 0, size, size);
          c.save();
          c.setTransform(scale, 0, 0, scale, size / 2, size / 2);
          draw(c, { t: 0, fraction, dark, hot: 0, working: false, pulse: 0, reduced: false, ...changes });
          c.restore();
          return new Uint32Array(c.getImageData(0, 0, size, size).data.buffer);
        },
        different(a: Uint32Array, b: Uint32Array) { return a.some((p, i) => p !== b[i]); },
      };
      const empty = frame(0);
      const unknown = frame(undefined);
      const lively = { working: true, hot: 1, pulse: 0.5 };
      // Compare to the unfilled track at every pixel, allowing a single antialiased edge pixel.
      let outside = 0, missing = 0, center = 0;
      for (const fraction of [0.001, 0.08, 0.25, 0.68, 0.99, 1]) {
        for (const time of [0, 0.8, 0.97]) {
          const data = frame(fraction, { ...lively, t: time });
          for (let i = 0; i < data.length; i++) {
            const x = (i % size + 0.5) / scale - 24, y = (Math.floor(i / size) + 0.5) / scale - 24;
            const r = Math.hypot(x, y);
            if (r < 13 && data[i]) center++;
            const turn = Math.PI * 2, end = fraction * turn;
            const angle = (Math.atan2(x, -y) + turn) % turn;
            if (data[i] !== empty[i]) {
              if (r > 23.5 + 1 / scale || Math.min(angle - end, turn - angle) * r > 1 / scale) outside++;
            } else if (r > 15.5 && r < 17.5 && Math.min(angle, end - angle) * r > 1 / scale) missing++;
          }
        }
      }
      const first = frame(0.08);
      const active = { working: true, t: 0.91, pulse: 0.5 };
      results.push({
        outside, missing, center,
        distinctUnknown: different(empty, unknown),
        emptyMoves: different(empty, frame(0, active)),
        unknownMoves: different(unknown, frame(undefined, active)),
        reducedMoves: different(frame(0.08, { reduced: true }), frame(0.08, { reduced: true, ...active })),
        flows: different(first, frame(0.08, { t: 0.4 })),
        comet: different(first, frame(0.08, { working: true })),
        hover: different(first, frame(0.08, { hot: 1 })),
        ripple: different(first, frame(0.08, { pulse: 0.5 })),
        persists: different(first, frame(0.08, { pulse: 1 })),
      });
    }
    return results;
  });
  for (const result of results) assert.deepEqual(result, {
    outside: 0, missing: 0, center: 0, distinctUnknown: true,
    emptyMoves: false, unknownMoves: false, reducedMoves: false,
    flows: true, comet: true, hover: true, ripple: true, persists: false,
  });
  assert.deepEqual(requests, []);
});
