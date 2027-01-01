import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const renderer = new URL('../src/pi/renderer/', import.meta.url);
const origin = 'https://friend-launch.test';

type LaunchControls = Pick<typeof import('../src/pi/renderer/launch'), 'prepareLaunch' | 'finishLaunch'>;

async function startLaunch(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(theme => (Reflect.get(window, 'launch') as LaunchControls).prepareLaunch(theme), theme);
}

async function seek(page: Page, time: number) {
  return page.evaluate(time => {
    const launch = document.querySelector('#friend-launch')!;
    const animations = launch.getAnimations({ subtree: true });
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = time;
    }
    const bounds = ['brand', 'cup-tilt', 'foam', 'splash-small', 'splash-tall'].map(id => {
      const element = document.getElementById(id)!;
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
    const end = Math.max(...animations.map(animation => Number(animation.effect?.getComputedTiming().endTime)));
    const wordmarkOpacity = getComputedStyle(document.getElementById('brand-word')!).opacity;
    return { bounds, end, wordmarkOpacity };
  }, time);
}

test('036 cold-start renderer plays the approved launch and yields to ready controls', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run the launch renderer in Chromium',
  timeout: 30_000,
}, async t => {
  const [html, icon, bundle] = await Promise.all([
    readFile(new URL('index.html', renderer), 'utf8'),
    readFile(new URL('../build/icon.svg', import.meta.url), 'utf8'),
    build({ bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'esm', stdin: {
      resolveDir: fileURLToPath(renderer),
      contents: `import './app.css';
        import './launch.css';
        import { prepareLaunch, finishLaunch } from './launch';
        window.launch = { prepareLaunch, finishLaunch };`,
    } }),
  ]);
  const responses: Record<string, { body: string; contentType: string }> = {
    '/': { body: html, contentType: 'text/html; charset=utf-8' },
    '/renderer.js': { body: bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text, contentType: 'application/javascript' },
    '/renderer.css': { body: bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text, contentType: 'text/css' },
    '/friend.svg': { body: icon, contentType: 'image/svg+xml' },
  };
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--use-mock-keychain', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());

  async function open(width: number, height: number, options: { reducedMotion?: 'reduce'; query?: string } = {}) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width, height }, reducedMotion: options.reducedMotion });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const response = url.origin === origin && responses[url.pathname];
      return response ? route.fulfill(response) : route.abort();
    });
    await page.goto(origin + (options.query ?? ''));
    return { page, errors };
  }

  for (const { width, height, theme } of [
    { width: 1312, height: 880, theme: 'light' },
    { width: 720, height: 544, theme: 'dark' },
  ] as const) {
    await t.test(`${theme} ${width}×${height}: cup, foam and splashes lift and the brand docks at the top left`, async sub => {
      const { page, errors } = await open(width, height);
      sub.after(() => page.close());
      await startLaunch(page, theme);
      const first = await seek(page, 0);
      const splash = await seek(page, 165);
      const rise = await seek(page, 550);
      const dock = await seek(page, 709);
      const [firstBrand] = first.bounds;
      const [riseBrand] = rise.bounds;
      const [dockBrand] = dock.bounds;
      assert.equal(Math.round(first.end), 780);
      assert.equal(Number(first.wordmarkOpacity), 0);
      assert.equal(Number(rise.wordmarkOpacity), 1);
      assert.ok(firstBrand.width > 0 && firstBrand.height > 0, 'the first frame should show the brand');
      assert.ok(firstBrand.x > width * 0.25 && firstBrand.x < width * 0.65, JSON.stringify(firstBrand));
      for (const [index, part] of ['cup', 'foam', 'small splash', 'tall splash'].entries()) {
        assert.ok(splash.bounds[index + 1].y < first.bounds[index + 1].y, `${part} should lift`);
      }
      assert.ok(riseBrand.y < firstBrand.y && riseBrand.x > dockBrand.x, 'the brand should rise on its way to the corner');
      assert.ok(dockBrand.x >= 0 && dockBrand.x < 120 && dockBrand.y >= 0 && dockBrand.y < 110, JSON.stringify(dockBrand));
      assert.ok(dockBrand.width < firstBrand.width, 'the docked wordmark should use the smaller corner size');
      const wordmark = page.locator('#brand-word');
      assert.match(await wordmark.textContent() ?? '', /Friend/);
      assert.deepEqual(errors, []);
    });
  }

  await t.test('the first ready state clears the launch immediately and keeps the retry button usable', async sub => {
    const { page, errors } = await open(720, 544);
    sub.after(() => page.close());
    const launch = page.locator('#friend-launch');
    await startLaunch(page, 'light');
    await seek(page, 110);
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'retry';
      button.textContent = '重试';
      button.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%)';
      button.onclick = () => { button.dataset.pressed = 'true'; };
      document.querySelector('#root')!.replaceChildren(button);
    });
    const retry = page.getByRole('button', { name: '重试' });
    await retry.click();
    assert.equal(await retry.getAttribute('data-pressed'), 'true');
    const result = await page.evaluate(() => {
      const { finishLaunch, prepareLaunch } = Reflect.get(window, 'launch') as LaunchControls;
      finishLaunch();
      const shownAfterReady = Boolean(document.querySelector('#friend-launch')?.getClientRects().length);
      finishLaunch();
      prepareLaunch('dark');
      return {
        shownAfterReady,
        shownAfterSecondReady: Boolean(document.querySelector('#friend-launch')?.getClientRects().length),
        completions: performance.getEntriesByName('friend-launch-finish').length,
      };
    });
    assert.deepEqual(result, { shownAfterReady: false, shownAfterSecondReady: false, completions: 1 });
    await launch.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

  await t.test('reduced motion shows no running launch animation', async sub => {
    const { page, errors } = await open(720, 544, { reducedMotion: 'reduce' });
    sub.after(() => page.close());
    await startLaunch(page, 'dark');
    const count = await page.evaluate(() => document.querySelector('#friend-launch')?.getAnimations({ subtree: true }).length ?? 0);
    assert.equal(count, 0);
    await page.evaluate(() => (Reflect.get(window, 'launch') as LaunchControls).finishLaunch());
    await page.locator('#friend-launch').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });

  await t.test('the companion view opens without a launch animation', async sub => {
    const { page, errors } = await open(420, 320, { query: '?companion=overlay' });
    sub.after(() => page.close());
    await startLaunch(page, 'light');
    assert.equal(await page.locator('#friend-launch').isVisible(), false);
    assert.equal(await page.evaluate(() => performance.getEntriesByName('friend-launch-start').length), 0);
    assert.deepEqual(errors, []);
  });
});
