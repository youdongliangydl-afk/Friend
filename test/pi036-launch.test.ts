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
    return ['cup-left', 'cup-right', 'brand-word'].map(id => {
      const element = document.getElementById(id)!;
      const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
      return { x, y, width, height, right, bottom, opacity: Number(getComputedStyle(element).opacity) };
    });
  }, time);
}

function cupDistance([left, right]: Awaited<ReturnType<typeof artwork>>) {
  return right.x + right.width / 2 - (left.x + left.width / 2);
}

async function rasterCups(page: Page, time: number) {
  return page.evaluate(async time => {
    (Reflect.get(window, 'launch') as LaunchControls).paintLaunch(time);
    const cup = document.querySelector<SVGSVGElement>('#cup-left')!;
    const left = cup.getBoundingClientRect();
    const right = document.querySelector('#cup-right')!.getBoundingClientRect();
    const silhouette = cup.cloneNode(true) as SVGSVGElement;
    silhouette.removeAttribute('style');
    silhouette.style.color = getComputedStyle(cup).color;
    silhouette.style.setProperty('--pi-paper', getComputedStyle(cup).getPropertyValue('--pi-paper'));
    for (const droplet of silhouette.querySelectorAll('[id^="splash-"]')) droplet.remove();
    const image = new Image();
    image.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(silhouette));
    await image.decode();

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(left.width * 2);
    canvas.height = Math.ceil(left.height * 2);
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let firstInk = canvas.width, lastInk = 0;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        if (data[4 * (y * canvas.width + x) + 3] < 128) continue;
        firstInk = Math.min(firstInk, x);
        lastInk = Math.max(lastInk, x + 1);
      }
    }
    if (!lastInk || Math.abs(left.width - right.width) > 1 || Math.abs(left.y - right.y) > 1)
      throw new Error('Expected two vertically aligned, mirrored cup silhouettes');
    // Mirrored copies share the same outermost row. Compare both rasterized
    // rims across the seam, excluding the SVG margins and airborne drops.
    const pixelWidth = left.width / canvas.width;
    return {
      gap: right.right - left.x - 2 * lastInk * pixelWidth,
      left: left.x + firstInk * pixelWidth,
      right: right.right - firstInk * pixelWidth,
    };
  }, time);
}

test('036 cold-start renderer plays the approved two-cup launch and yields to user input', {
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

  async function open(width: number, height: number, options: { theme?: 'light' | 'dark'; reducedMotion?: 'reduce'; query?: string; deferStyles?: boolean } = {}) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width, height }, reducedMotion: options.reducedMotion });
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

  await t.test('preload preceding the external stylesheet still centres the complete Friend wordmark', async sub => {
    const { page, errors } = await open(1312, 880, { deferStyles: true });
    sub.after(() => page.close());
    for (const ms of [undefined, 0, 260, 405]) {
      const [, , word] = await artwork(page, ms);
      assert.ok(word.x > 0 && word.right < 1312 && word.y > 0 && word.bottom < 880, JSON.stringify(word));
      assert.ok(Math.abs((word.x + word.right) / 2 - 656) < 8, JSON.stringify(word));
      assert.ok(word.width > 650 && word.width < 850);
    }
    assert.deepEqual(errors, []);
  });

  for (const { width, height, theme, mode } of [
    { width: 1312, height: 880, theme: 'light', mode: 'work' },
    { width: 720, height: 544, theme: 'dark', mode: 'personal' },
  ] as const) {
    await t.test(`${theme} ${width}×${height}: large first frame, clink, rebound and actual sidebar landing`, async sub => {
      const { page, errors, timing } = await open(width, height, { theme });
      sub.after(() => page.close());
      const first = await artwork(page);
      const opening = await rasterCups(page, 0);
      const wordmark = first[2];
      const visibleWidth = Math.max(opening.right, wordmark.right) - Math.min(opening.left, wordmark.x);
      assert.ok(visibleWidth >= width / 2, `opening artwork spans only ${visibleWidth}px of a ${width}px viewport`);
      assert.ok(first.every(part => part.opacity > 0.9 && part.width > 0 && part.height > 0 &&
        part.x >= 0 && part.right <= width && part.y >= 0 && part.bottom <= height), JSON.stringify(first));
      assert.match(await page.locator('#brand-word').textContent() ?? '', /Friend/);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);

      const contact = await artwork(page, timing.contact);
      const rebound = await artwork(page, timing.rebound);
      const shrink = await artwork(page, timing.shrink + (timing.dock - timing.shrink) / 2);
      assert.ok(cupDistance(contact) < cupDistance(first), 'the cups should move toward each other');
      const { gap: clinkGap } = await rasterCups(page, timing.contact);
      assert.ok(clinkGap <= 0.5 && clinkGap >= -2, `cup silhouette gap at contact: ${clinkGap}px`);
      const { gap: reboundGap } = await rasterCups(page, timing.rebound);
      assert.ok(reboundGap > 2, `cup silhouette gap after rebound: ${reboundGap}px`);
      assert.ok(rebound.every((part, i) => Math.abs(part.height - first[i].height) < 1),
        'the cups and wordmark should stay large through the rebound');
      assert.ok(shrink[2].height < rebound[2].height, 'the wordmark should shrink after the rebound');

      await page.evaluate(mode => {
        Reflect.get(window, 'mountRail')(mode);
        (Reflect.get(window, 'launch') as LaunchControls).finishLaunch();
      }, mode);
      const [left, right, word] = await artwork(page, timing.dock);
      const railIcon = await page.locator('.pi-sidebar .pa-brand svg').boundingBox();
      assert.ok(railIcon);
      assert.ok(Math.abs(left.x - railIcon.x) < 2 && Math.abs(left.y - railIcon.y) < 2,
        JSON.stringify({ launchIcon: left, railIcon }));
      assert.ok(Math.abs(left.width - railIcon.width) < 2 && Math.abs(word.x - railIcon.x - railIcon.width - 7) < 2,
        JSON.stringify({ launchIcon: left, launchWord: word, railIcon }));
      assert.ok(right.opacity < 0.1, 'only the docked cup should remain visible');
      sub.diagnostic(`opening span ${Math.round(visibleWidth)}px/${width}px, silhouette gap ${clinkGap.toFixed(1)}px, rebound gap ${reboundGap.toFixed(1)}px, dock at (${left.x}, ${left.y})`);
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
    assert.ok(cupDistance(await artwork(page)) < cupDistance(first));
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
