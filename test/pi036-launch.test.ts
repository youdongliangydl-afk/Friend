import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const renderer = new URL('../src/pi/renderer/', import.meta.url);
const origin = 'https://friend-launch.test';

type LaunchControls = typeof import('../src/pi/renderer/launch');

async function artwork(page: Page, time?: number) {
  return page.evaluate(time => {
    const launch = Reflect.get(window, 'launch') as LaunchControls;
    if (time !== undefined) launch.paintLaunch(time);
    const [cup, word] = ['cup-left', 'brand-word'].map(id => {
      const element = document.getElementById(id)!;
      const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
      return { x, y, width, height, right, bottom, opacity: Number(getComputedStyle(element).opacity) };
    });
    const text = document.getElementById('brand-word')!.firstChild!;
    const letter = document.createRange();
    letter.setStart(text, 0);
    letter.setEnd(text, 1);
    return { cup, word, firstLetterRight: letter.getBoundingClientRect().right };
  }, time);
}

type Artwork = Awaited<ReturnType<typeof artwork>>;

function pieceSeparation({ cup, word }: Artwork) {
  return word.x + word.width / 2 - (cup.x + cup.width / 2);
}

async function rasterArtwork(page: Page, time: number, excludeDrops = false) {
  await artwork(page, time);
  // Use the actual Chromium-composited SVG and native font. Separate the
  // layers so any overlap cannot be concealed by the layer painted on top.
  const mask = `
    html, body, #launch-paper { background: black !important; }
    #root { visibility: hidden !important; }
    #cup-left, #brand-word { color: white !important; --pi-paper: black !important; }
    ${excludeDrops ? '[id^="splash-"] { visibility: hidden !important; }' : ''}
  `;
  const cupImage = await page.screenshot({ style: mask + '#brand-word { visibility: hidden !important; }' });
  const wordImage = await page.screenshot({ style: mask + '#cup-left { visibility: hidden !important; }' });
  const silhouettes = await page.evaluate(async ([cupImage, wordImage]) => {
    const [cup, word] = await Promise.all([cupImage, wordImage].map(async png => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let left = image.width, right = 0, top = image.height, bottom = 0;
      const rows = [];
      for (let y = 0; y < image.height; y++) {
        let rowLeft = image.width, rowRight = 0;
        for (let x = 0; x < image.width; x++) {
          if (data[(y * image.width + x) * 4] < 128) continue;
          rowLeft = Math.min(rowLeft, x);
          rowRight = x + 1;
        }
        if (rowRight === 0) {
          rows.push(null);
          continue;
        }
        rows.push({ left: rowLeft, right: rowRight });
        left = Math.min(left, rowLeft);
        right = Math.max(right, rowRight);
        top = Math.min(top, y);
        bottom = y + 1;
      }
      if (!right) throw new Error('Expected visible launch artwork');
      return { left, right, top, bottom, rows };
    }));
    const scale = devicePixelRatio;
    let closest = { gap: Infinity, x: 0, y: 0 };
    for (const [y, rim] of cup.rows.entries()) {
      const glyph = word.rows[y];
      if (!rim || !glyph) continue;
      const gap = glyph.left - rim.right;
      if (gap < closest.gap) closest = { gap, x: (rim.right + glyph.left) / 2, y: y + 0.5 };
    }
    const [cupBounds, wordBounds] = [cup, word].map(({ left, right, top, bottom }) => ({
      left: left / scale, right: right / scale, top: top / scale, bottom: bottom / scale,
    }));
    return {
      cup: cupBounds,
      word: wordBounds,
      closest: { gap: closest.gap / scale, x: closest.x / scale, y: closest.y / scale },
    };
  }, [cupImage.toString('base64'), wordImage.toString('base64')]);
  return silhouettes;
}

function checkInside({ cup, word }: Awaited<ReturnType<typeof rasterArtwork>>, width: number, height: number) {
  for (const part of [cup, word]) {
    assert.ok(part.left > 0 && part.right < width && part.top > 0 && part.bottom < height,
      `artwork touches a viewport clip edge: ${JSON.stringify(part)}`);
  }
}

function near(actual: number, expected: number, tolerance: number, label: string) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: got ${actual}, expected ${expected} ± ${tolerance}px`);
}

test('036 cold-start renderer plays the single-cup and wordmark launch and yields to user input', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run the launch renderer in Chromium',
  timeout: 60_000,
}, async t => {
  const [html, icon, bundle] = await Promise.all([
    readFile(new URL('index.html', renderer), 'utf8'),
    readFile(new URL('../build/icon.svg', import.meta.url), 'utf8'),
    build({ bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'esm', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      stdin: {
        loader: 'tsx',
        resolveDir: fileURLToPath(renderer),
        contents: `import './app.css';
          import './navigation.css';
          import './launch.css';
          import * as launch from './launch';
          import { SidebarChrome } from './SidebarChrome';
          import { createRoot } from 'react-dom/client';
          import { flushSync } from 'react-dom';
          window.launch = launch;
          window.mountRail = mode => {
            const root = createRoot(document.getElementById('root'));
            flushSync(() => root.render(<div className="pi-app" data-workspace-mode={mode}>
              <aside className={'pi-sidebar' + (mode === 'personal' ? ' pi-personal-sidebar' : '')}>
                <SidebarChrome title="收起侧栏" onCollapse={() => {}} />
              </aside>
            </div>));
          };`,
      },
    }),
  ]);
  const responses: Record<string, { body: string; contentType: string }> = {
    '/': { body: html, contentType: 'text/html; charset=utf-8' },
    '/renderer.js': { body: bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text, contentType: 'application/javascript' },
    '/renderer.css': { body: bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text, contentType: 'text/css' },
    '/friend.svg': { body: icon, contentType: 'image/svg+xml' },
  };
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-gpu', '--use-mock-keychain', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());

  async function open(width: number, height: number, options: { theme?: 'light' | 'dark'; reducedMotion?: 'reduce'; query?: string; deferStyles?: boolean; deviceScaleFactor?: number } = {}) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width, height },
      deviceScaleFactor: options.deviceScaleFactor, reducedMotion: options.reducedMotion });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const response = url.origin === origin && responses[url.pathname];
      return response ? route.fulfill(response) : route.abort();
    });
    await page.goto(origin + (options.query ?? ''));
    const timing = await page.evaluate(({theme, deferStyles}) => {
      const css = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')!;
      if (deferStyles) css.media = 'not all';
      const launch = Reflect.get(window, 'launch') as LaunchControls;
      launch.prepareLaunch(theme);
      if (deferStyles) css.media = 'all';
      return launch.launchTiming;
    }, { theme: options.theme ?? 'light', deferStyles: options.deferStyles });
    return { page, errors, timing, launch: page.locator('#friend-launch') };
  }

  await t.test('preload preceding the external stylesheet preserves complete artwork and sizing', async sub => {
    const { page, errors, timing } = await open(1312, 880, { deferStyles: true });
    sub.after(() => page.close());
    const precss = await artwork(page);
    assert.deepEqual(precss, await artwork(page, 0));
    checkInside(await rasterArtwork(page, 0), 1312, 880);
    checkInside(await rasterArtwork(page, timing.contact), 1312, 880);
    assert.deepEqual(errors, []);
  });

  for (const { width, height, theme, mode, deviceScaleFactor } of [
    { width: 1312, height: 880, theme: 'light', mode: 'work', deviceScaleFactor: 1 },
    { width: 1312, height: 880, theme: 'light', mode: 'personal', deviceScaleFactor: 2 },
    { width: 720, height: 544, theme: 'dark', mode: 'personal', deviceScaleFactor: 1 },
    { width: 1830, height: 590, theme: 'light', mode: 'work', deviceScaleFactor: 1 },
    // A 1312×880 unscaled content window at 125% has 1050×704 layout CSS px.
    { width: 1050, height: 704, theme: 'dark', mode: 'personal', deviceScaleFactor: 1.25 },
  ] as const) {
    await t.test(`${theme} ${width}×${height} at ${deviceScaleFactor}×: edge entry, visible rim and F contact, rebound and live sidebar docking`, async sub => {
      const { page, errors, timing } = await open(width, height, { theme, deviceScaleFactor });
      sub.after(() => page.close());
      assert.equal(await page.locator('#friend-launch svg').count(), 1);
      assert.equal(await page.locator('#cup-right').count(), 0);
      assert.equal(await page.locator('#brand-word').textContent(), 'Friend');
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.ok(timing.contact < timing.rebound && timing.rebound <= timing.shrink &&
        timing.shrink < timing.dock && timing.dock < timing.duration);

      const first = await artwork(page);
      const opening = await rasterArtwork(page, 0);
      checkInside(opening, width, height);
      near(opening.cup.left, 0, 5, 'visible cup at left edge');
      near(opening.word.right, width, 5, 'visible d at right edge');
      near((opening.cup.top + opening.cup.bottom) / 2, height / 2, 2, 'opening cup vertical midpoint');
      near((opening.word.top + opening.word.bottom) / 2, height / 2, 3, 'opening Friend vertical midpoint');
      // The approved linear reference is 2/3 of the original RC5 cup and wordmark.
      near(first.cup.width, Math.min(.435 * width, .57 * height) * 2 / 3, 2, 'RC5 cup at 2/3');
      near(first.word.width, Math.min(.58 * width, 1.06 * height) * 2 / 3, 2, 'RC5 wordmark at 2/3');

      const approach = await rasterArtwork(page, timing.contact / 2, true);
      const beforeContact = await rasterArtwork(page, timing.contact - 8);
      assert.ok(beforeContact.closest.gap >= 0, 'no ink crosses the wordmark on the way to contact');
      const contact = await rasterArtwork(page, timing.contact, true);
      const collisionFrame = await artwork(page, timing.contact);
      checkInside(contact, width, height);
      assert.ok(approach.cup.left > opening.cup.left && contact.cup.left > approach.cup.left,
        'cup travels from the left to the centre');
      assert.ok(approach.word.right < opening.word.right && contact.word.right < approach.word.right,
        'Friend travels from the right to the centre');
      assert.ok(approach.closest.gap > 6, 'the visible shapes are separated before impact');
      assert.equal(contact.closest.gap, 0, 'visible cup rim and F share a scanline at impact');
      near(contact.closest.x, width / 2, 4, 'impact x-coordinate');
      near(contact.closest.y, height / 2, 8, 'impact y-coordinate');
      assert.ok(contact.closest.x < collisionFrame.firstLetterRight, 'the cup hits the first letter');
      near(collisionFrame.word.width, first.word.width, 2, 'full-size wordmark at impact');
      const heldContact = await rasterArtwork(page, timing.release);
      assert.equal(heldContact.closest.gap, 0, 'the complete artwork maintains touch without covering the letter');

      const rebound = await rasterArtwork(page, timing.rebound, true);
      const recoilFrame = await artwork(page, timing.rebound);
      assert.ok(rebound.closest.gap > 2, `artwork separates after contact: ${rebound.closest.gap}px`);
      near(recoilFrame.word.width, first.word.width, 2, 'full-size wordmark through rebound');
      const reboundCupWidth = await page.locator('#cup-left').evaluate(cup => {
        const { a, b } = new DOMMatrix(getComputedStyle(cup).transform);
        return Math.hypot(a, b) * cup.clientWidth;
      });
      near(reboundCupWidth, first.cup.width, 2, 'full-size cup through rebound');

      await page.evaluate(mode => {
        Reflect.get(window, 'mountRail')(mode);
        (Reflect.get(window, 'launch') as LaunchControls).finishLaunch();
      }, mode);
      const middle = timing.shrink + (timing.dock - timing.shrink) / 2;
      const middleInk = await rasterArtwork(page, middle);
      checkInside(middleInk, width, height);
      assert.ok(middleInk.closest.gap >= -1, 'cup and text stay legible as they shrink');
      const flight = await artwork(page, middle);
      assert.ok(flight.word.width < recoilFrame.word.width && flight.word.width > 76, 'wordmark shrinks gradually');
      const justBeforeDock = await artwork(page, timing.dock - 16);
      const dock = await artwork(page, timing.dock);
      near(justBeforeDock.cup.x, dock.cup.x, 5, 'cup approaches its dock without a final jump');
      near(justBeforeDock.word.x, dock.word.x, 5, 'wordmark approaches its dock without a final jump');
      const railIcon = await page.locator('.pi-sidebar .pa-brand svg').boundingBox();
      assert.ok(railIcon);
      near(dock.cup.x, railIcon.x, 2, 'dock icon x');
      near(dock.cup.y, railIcon.y, 2, 'dock icon y');
      near(dock.cup.width, railIcon.width, 2, 'unchanged sidebar icon size');
      near(dock.word.x, railIcon.x + railIcon.width + 7, 2, 'dock wordmark x');
      near(dock.word.y + dock.word.height / 2, railIcon.y + railIcon.height / 2, 2, 'dock wordmark y');
      sub.diagnostic(`opening cup ${first.cup.width.toFixed(1)}px, wordmark ${first.word.width.toFixed(1)}px; ` +
        `ink gap ${contact.closest.gap.toFixed(1)}px at (${contact.closest.x.toFixed(1)}, ${contact.closest.y.toFixed(1)}), ` +
        `rebound gap ${rebound.closest.gap.toFixed(1)}px; dock at (${dock.cup.x}, ${dock.cup.y})`);
      assert.deepEqual(errors, []);
    });
  }

  await t.test('the prepared artwork stays on the first frame until actual show, then completes once', async sub => {
    const { page, errors, timing, launch } = await open(1312, 880);
    sub.after(() => page.close());
    await page.clock.install();
    const first = await artwork(page);
    await page.clock.runFor(timing.duration + 100);
    assert.deepEqual(await artwork(page), first);
    await page.evaluate(() => {
      const { finishLaunch, playLaunch } = Reflect.get(window, 'launch') as LaunchControls;
      finishLaunch();
      playLaunch();
    });
    await page.clock.runFor(timing.contact + 20);
    assert.equal(await launch.isVisible(), true);
    assert.ok(pieceSeparation(await artwork(page)) < pieceSeparation(first));
    await page.clock.runFor(timing.duration);
    assert.equal(await launch.isVisible(), false);
    await page.evaluate(() => {
      const { prepareLaunch, finishLaunch, playLaunch } = Reflect.get(window, 'launch') as LaunchControls;
      prepareLaunch('dark');
      playLaunch();
      finishLaunch();
    });
    assert.equal(await launch.isVisible(), false);
    assert.deepEqual(errors, []);
  });

  await t.test('a collapsed sidebar lets the artwork fade at the centre without flying to an empty corner', async sub => {
    const { page, errors, timing } = await open(720, 544);
    sub.after(() => page.close());
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).finishLaunch());
    const start = await artwork(page, timing.shrink);
    const fading = await artwork(page, (timing.shrink + timing.dock) / 2);
    const end = await artwork(page, timing.dock);
    assert.equal(start.cup.opacity, 1);
    assert.ok(fading.cup.opacity > 0 && fading.cup.opacity < 1);
    assert.equal(fading.word.opacity, fading.cup.opacity);
    assert.equal(end.cup.opacity, 0);
    assert.equal(end.word.opacity, 0);
    near((end.cup.x + end.word.right) / 2, 360, 1, 'collapsed sidebar exit x');
    near(end.cup.y + end.cup.height / 2, 272, 1, 'collapsed sidebar exit y');
    assert.deepEqual(errors, []);
  });

  await t.test('readiness after the motion ends clears the artwork in the same call', async sub => {
    const { page, errors, launch, timing } = await open(720, 544);
    sub.after(() => page.close());
    await page.clock.install();
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).playLaunch());
    await page.clock.runFor(timing.duration + 100);
    assert.equal(await launch.isVisible(), true);
    const visibleAfterReady = await page.evaluate(() => {
      (Reflect.get(window, 'launch') as LaunchControls).finishLaunch();
      return Boolean(document.querySelector('#friend-launch')?.getClientRects().length);
    });
    assert.equal(visibleAfterReady, false);
    assert.deepEqual(errors, []);
  });

  await t.test('the welcome modal keeps focus underneath the same first frame and receives the first key', async sub => {
    const { page, errors, launch } = await open(720, 544);
    sub.after(() => page.close());
    await page.evaluate(() => {
      const intro = document.createElement('dialog');
      intro.className = 'companion-intro';
      intro.style.cssText = 'height:100vh;width:100vw;margin:0;border:0;padding:0;max-width:none;max-height:none';
      intro.innerHTML = '<input aria-label="称呼">';
      document.querySelector('#root')!.append(intro);
      (Reflect.get(window, 'launch') as LaunchControls).finishLaunch();
      intro.showModal();
    });
    const box = await page.locator('#friend-launch:popover-open').boundingBox();
    assert.deepEqual(box, { x: 0, y: 0, width: 720, height: 544 });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT');
    await page.keyboard.type('Q');
    assert.equal(await page.getByRole('textbox').inputValue(), 'Q');
    assert.equal(await launch.count(), 0);
    assert.equal(await page.locator('dialog:modal').count(), 1);
    assert.deepEqual(errors, []);
  });

  await t.test('a click skips the launch and reaches the original control', async sub => {
    const { page, errors, launch } = await open(720, 544);
    sub.after(() => page.close());
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.textContent = '继续';
      button.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%)';
      button.onclick = () => { button.dataset.pressed = 'true'; };
      document.querySelector('#root')!.replaceChildren(button);
      (Reflect.get(window, 'launch') as LaunchControls).playLaunch();
    });
    assert.equal(await launch.isVisible(), true);
    assert.equal(await launch.getAttribute('aria-hidden'), 'true');
    assert.equal(await launch.evaluate(el => (el as HTMLElement).inert), true);
    const button = page.getByRole('button', { name: '继续' });
    await button.click();
    assert.equal(await button.getAttribute('data-pressed'), 'true');
    assert.equal(await launch.isVisible(), false);
    assert.deepEqual(errors, []);
  });

  await t.test('typing skips the launch and reaches the already focused input', async sub => {
    const { page, errors, launch } = await open(720, 544);
    sub.after(() => page.close());
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.setAttribute('aria-label', '输入消息');
      document.querySelector('#root')!.replaceChildren(input);
      input.focus();
      (Reflect.get(window, 'launch') as LaunchControls).playLaunch();
    });
    assert.equal(await launch.isVisible(), true);
    await page.keyboard.press('A');
    assert.equal(await page.getByRole('textbox', { name: '输入消息' }).inputValue(), 'A');
    assert.equal(await launch.isVisible(), false);
    assert.deepEqual(errors, []);
  });

  await t.test('the first error removes the launch before show and keeps retry usable', async sub => {
    const { page, errors, launch } = await open(720, 544);
    sub.after(() => page.close());
    const visibleAfterError = await page.evaluate(() => {
      const { finishLaunch, playLaunch } = Reflect.get(window, 'launch') as LaunchControls;
      const retry = document.createElement('button');
      retry.textContent = '重试';
      retry.onclick = () => { retry.dataset.pressed = 'true'; };
      document.querySelector('#root')!.replaceChildren(retry);
      finishLaunch(true);
      playLaunch();
      return Boolean(document.querySelector('#friend-launch')?.getClientRects().length);
    });
    assert.equal(visibleAfterError, false);
    assert.equal(await launch.isVisible(), false);
    const retry = page.getByRole('button', { name: '重试' });
    await retry.click();
    assert.equal(await retry.getAttribute('data-pressed'), 'true');
    assert.deepEqual(errors, []);
  });

  await t.test('reduced motion stays on a static frame and clears on readiness', async sub => {
    const { page, errors, timing, launch } = await open(720, 544, { reducedMotion: 'reduce' });
    sub.after(() => page.close());
    await page.clock.install();
    const initial = await artwork(page);
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).playLaunch());
    await page.clock.runFor(timing.duration + 100);
    assert.deepEqual(await artwork(page), initial);
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).finishLaunch());
    assert.equal(await launch.isVisible(), false);
    assert.deepEqual(errors, []);
  });

  await t.test('the companion view skips launch even when signaled to play', async sub => {
    const { page, errors, launch } = await open(420, 320, { query: '?companion=overlay' });
    sub.after(() => page.close());
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).playLaunch());
    assert.equal(await launch.isVisible(), false);
    assert.deepEqual(errors, []);
  });
});
