import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const renderer = new URL('../src/pi/renderer/', import.meta.url);
const origin = 'https://friend-native-launch.test';

// Run the real preload before parsing and a separate renderer bundle, with
// only Electron IPC and the macOS host replaced by a controllable fixture.
const host = `
  const listeners = new Map();
  const log = [];
  const fixture = window.fixture = {
    log, emit(channel, ...args) { for (const f of listeners.get(channel) ?? []) f({}, ...args); },
    listeners: () => [...listeners].filter(([k, v]) => k.includes('Launch') && v.size).map(([k]) => k)
  };
  export const ipcRenderer = {
    on(channel, f) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(f);
    },
    removeListener(channel, f) { listeners.get(channel)?.delete(f); },
    send(...args) { log.push(args); },
    invoke(channel) {
      log.push([channel]);
      if (channel !== 'pi:nativeLaunch') throw Error('unexpected IPC');
      fixture.emit('pi:playLaunch', true);
      return new Promise((resolve, reject) => Object.assign(fixture, {resolve, reject}));
    }
  };
  export const contextBridge = { exposeInMainWorld(name, api) { window[name] = api; } };
  export const webUtils = {};
`;

type State = { ready: boolean; hidden: boolean; rail: null | { left: number; top: number; width: number; height: number } };
type Fixture = {
  log: [string, State][];
  emit: (channel: string, data?: boolean | { reason: string; input?: string }) => void;
  resolve: (active: boolean) => void;
  reject: () => void;
  listeners: () => string[];
  finish: (error?: boolean) => void;
};
declare global { interface Window { fixture: Fixture } }

async function status(page: Page) {
  return page.evaluate(() => ({
    channels: window.fixture.log.map(x => x[0]),
    states: window.fixture.log.filter(x => x[0] === 'pi:nativeLaunchState').map(x => x[1]),
    listeners: window.fixture.listeners(),
    active: !!document.querySelector('#friend-launch[data-native-launch]'),
    animations: document.getAnimations().filter(a => (a.effect as KeyframeEffect)?.target?.closest('#friend-launch')).length,
    marks: performance.getEntriesByName('friend-launch-finish').map(m => (m as PerformanceMark).detail),
    start: performance.getEntriesByName('friend-launch-start').length,
    ready: performance.getEntriesByName('friend-launch-ready').length,
  }));
}

test('036 native launch preload and renderer handoff', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run in headless Chromium',
  timeout: 45_000,
}, async t => {
  const [html, css, preload, render] = await Promise.all([
    readFile(new URL('index.html', renderer), 'utf8'),
    readFile(new URL('launch.css', renderer), 'utf8'),
    build({ bundle: true, write: false, entryPoints: [fileURLToPath(new URL('../preload.ts', renderer))],
      plugins: [{ name: 'offline-host', setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'host' }));
        b.onLoad({ filter: /.*/, namespace: 'host' }, () => ({ contents: host }));
      } }] }),
    build({ bundle: true, write: false, stdin: { resolveDir: fileURLToPath(renderer),
      contents: "import { finishLaunch } from './launch'; window.fixture.finish = finishLaunch;" } }),
  ]);
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--use-mock-keychain', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  async function open(query = '', flags = ['--friend-native-launch'], reducedMotion?: 'reduce') {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', deviceScaleFactor: 2.5, reducedMotion });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    await page.addInitScript({ content: `window.process = { isMainFrame: true, argv: ${JSON.stringify(['--friend-launch=dark', ...flags])} };\n${preload.outputFiles[0].text}` });
    await page.route('**/*', route => {
      switch (new URL(route.request().url()).pathname) {
        case '/': return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
        case '/renderer.js': return route.fulfill({ contentType: 'text/javascript', body: render.outputFiles[0].text });
        case '/renderer.css': return route.fulfill({ contentType: 'text/css', body: css });
        default: return route.abort();
      }
    });
    await page.goto(origin + query);
    return page;
  }
  await t.test('reduced motion already set in preload dismisses the native layer before requesting playback', async () => {
    const page = await open('', undefined, 'reduce');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await page.locator('#friend-launch').isVisible(), false);
    assert.equal(await page.locator('.pi-loading > div').evaluate(el => getComputedStyle(el).opacity), '1');
    const initial = await status(page);
    assert.deepEqual(initial.channels, ['pi:launchFinished']);
    assert.deepEqual(initial.listeners, []);
    assert.deepEqual(initial.marks.map(m => m.reason), ['reduced-motion']);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => { window.fixture.emit('pi:playLaunch', true); window.fixture.finish(); });
    const end = await status(page);
    assert.deepEqual(end.channels, initial.channels);
    assert.equal(end.start, 0);
    assert.equal(end.animations, 0);
    assert.equal(end.active, false);
  });
  await t.test('one hidden web stage, actual CSS rail, modal, collapsed sidebar and once-only end', async () => {
    const page = await open();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await page.locator('#friend-launch').isVisible(), false);
    assert.equal(await page.locator('.pi-loading > div').evaluate(el => getComputedStyle(el).opacity), '1');
    assert.equal(await page.evaluate(() => Object.keys(Reflect.get(window, 'friendPi')).some(k => /launch/i.test(k))), false);
    await page.evaluate(() => window.fixture.resolve(true));
    const first = await status(page);
    assert.deepEqual(first.states, [{ ready: false, hidden: false, rail: null }]);
    assert.equal(first.animations, 0);
    assert.equal(first.active, true);
    await page.evaluate(() => {
      const root = document.getElementById('root')!;
      root.innerHTML = '<aside class="pi-sidebar"><div class="pa-brand"><svg width="33" height="33" style="position:fixed;left:21px;top:67px"></svg>Friend</div></aside>';
      window.fixture.finish();
      window.fixture.finish();
      window.fixture.emit('pi:playLaunch', false);
      window.fixture.emit('pi:playLaunch', true);
    });
    const rail = { left: 21, top: 67, width: 33, height: 33 };
    const ready = await status(page);
    assert.deepEqual(ready.states.slice(1), [{ ready: true, hidden: false, rail }]);
    assert.equal(ready.ready, 1);
    assert.equal(ready.start, 1);
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.className = 'companion-intro';
      dialog.innerHTML = '<input aria-label="名字">';
      document.getElementById('root')!.append(dialog);
      dialog.showModal();
    });
    assert.equal((await status(page)).states.at(-1)?.rail, null);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT');
    await page.evaluate(() => document.querySelector('dialog')!.remove());
    assert.deepEqual((await status(page)).states.at(-1)?.rail, rail);
    await page.evaluate(() => { document.querySelector('aside')!.hidden = true; window.dispatchEvent(new Event('resize')); });
    assert.equal((await status(page)).states.at(-1)?.rail, null);
    await page.evaluate(() => {
      window.fixture.emit('pi:nativeLaunchEnded', { reason: 'complete' });
      window.fixture.emit('pi:nativeLaunchEnded', { reason: 'complete' });
      window.fixture.emit('pi:playLaunch', true);
      window.dispatchEvent(new Event('keydown'));
    });
    const end = await status(page);
    assert.equal(end.animations, 0);
    assert.equal(end.active, false);
    assert.deepEqual(end.listeners, []);
    assert.equal(end.channels.filter(c => c === 'pi:launchFinished').length, 1);
    assert.deepEqual(end.marks.map(m => m.reason), ['complete']);
  });
  await t.test('slow shell keeps just the small HTML loader when the native deadline elapses before ready', async () => {
    const page = await open();
    await page.evaluate(() => window.fixture.resolve(true));
    const loader = page.locator('.pi-loading > div');
    const visible = async () => {
      assert.equal(await loader.count(), 1);
      assert.equal(await loader.evaluate(el => getComputedStyle(el).opacity), '1');
      assert.equal(await loader.locator('img.pi-brand-mark').isVisible(), true);
      assert.equal(await page.locator('#friend-launch').isVisible(), false);
      assert.equal(await page.locator('#launch-paper').isVisible(), false);
    };
    await visible();
    await page.evaluate(() => window.fixture.emit('pi:nativeLaunchEnded', { reason: 'timeout' }));
    await visible();
    await page.evaluate(() => { window.fixture.finish(); window.fixture.emit('pi:playLaunch', true); });
    const end = await status(page);
    assert.deepEqual(end.listeners, []);
    assert.equal(end.marks[0].reason, 'timeout');
    assert.equal(end.animations, 0);
    assert.deepEqual(end.channels, ['pi:nativeLaunch', 'pi:nativeLaunchState', 'pi:launchFinished']);
  });
  await t.test('host termination before the first frame preserves input or error and ignores untrusted details', async () => {
    for (const detail of [{ reason: 'input', input: 'keydown' }, { reason: 'error' }, undefined]) {
      const page = await open();
      await page.evaluate(detail => {
        window.fixture.emit('pi:nativeLaunchEnded', detail);
        window.fixture.resolve(true);
        window.fixture.finish();
        window.fixture.emit('pi:playLaunch', true);
      }, detail);
      const end = await status(page);
      assert.deepEqual(end.channels, ['pi:nativeLaunch', 'pi:launchFinished']);
      assert.equal(end.animations, 0);
      assert.equal(end.marks.length, 1);
      assert.equal(end.marks[0].reason, detail?.reason ?? 'error');
      assert.equal(end.marks[0].input, detail?.input);
    }
  });
  await t.test('active native layer yields to a real first click and exposes retry on a load failure', async () => {
    for (const error of [false, true]) {
      const page = await open();
      await page.evaluate(() => window.fixture.resolve(true));
      await page.evaluate(error => {
        const root = document.getElementById('root')!;
        root.innerHTML = '<div class="pi-loading"><div><button>重试</button></div></div>';
        const button = root.querySelector('button')!;
        button.onclick = () => { button.textContent = '已点击'; };
        if (error) window.fixture.finish(true);
      }, error);
      await page.getByRole('button', { name: '重试' }).click();
      assert.equal(await page.getByRole('button').innerText(), '已点击');
      const end = await status(page);
      assert.equal(end.marks.length, 1);
      assert.equal(end.marks[0].reason, error ? 'error' : 'input');
      assert.deepEqual(end.channels, ['pi:nativeLaunch', 'pi:nativeLaunchState', 'pi:launchFinished']);
    }
  });
  for (const event of ['pointerdown', 'keydown', 'wheel', 'beforeinput', 'paste', 'ended', 'error', 'reduced-motion']) {
    await t.test(event + ' while attachment is pending cannot restart playback or swallow input', async () => {
      const page = await open();
      if (event === 'reduced-motion') {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.waitForSelector('#friend-launch', { state: 'detached' });
      } else {
        assert.ok(await page.evaluate(event => {
          const root = document.getElementById('root')!;
          root.innerHTML = '<div class="pi-loading"><div><button>重试</button></div></div>';
          if (event === 'ended') window.fixture.emit('pi:nativeLaunchEnded', { reason: 'complete' });
          else if (event === 'error') window.fixture.finish(true);
          else {
            let reached = false;
            const button = root.querySelector('button')!;
            button.addEventListener(event, () => { reached = true; });
            return button.dispatchEvent(new Event(event, { cancelable: true, bubbles: true })) && reached;
          }
          return getComputedStyle(root.querySelector('.pi-loading > div')!).opacity === '1';
        }, event));
      }
      await page.evaluate(() => { window.fixture.resolve(false); window.fixture.finish(); window.fixture.emit('pi:playLaunch', true); });
      const end = await status(page);
      assert.deepEqual(end.channels, ['pi:nativeLaunch', 'pi:launchFinished']);
      assert.deepEqual(end.listeners, []);
      assert.equal(end.active, false);
      assert.equal(end.animations, 0);
      assert.equal(end.marks.length, 1);
      assert.equal(end.marks[0].reason, event === 'ended' ? 'complete' : ['error', 'reduced-motion'].includes(event) ? event : 'input');
    });
  }
  for (const reject of [true, false]) {
    await t.test('late ' + (reject ? 'rejection' : 'false') + ' preserves browser animation and dialog focus', async () => {
      const page = await open();
      await page.evaluate(reject => {
        document.getElementById('root')!.innerHTML = '<dialog class="companion-intro"><input></dialog>';
        document.querySelector('dialog')!.showModal();
        window.fixture.finish();
        if (reject) window.fixture.reject();
        else window.fixture.resolve(false);
      }, reject);
      const state = await status(page);
      assert.equal(state.animations, 5);
      assert.equal(state.active, false);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT');
      await page.keyboard.type('a');
      assert.equal(await page.locator('input').inputValue(), 'a');
      assert.deepEqual((await status(page)).channels, ['pi:nativeLaunch', 'pi:launchFinished']);
    });
  }
  await t.test('non-native, overlay, query and reload never attach', async () => {
    const web = await open('', []);
    assert.deepEqual((await status(web)).channels, []);
    assert.ok(await web.locator('#friend-launch').isVisible());
    for (const page of [await open('?overlay'), await open('', ['--friend-native-launch', '--friend-companion=overlay'])]) {
      assert.deepEqual((await status(page)).channels, []);
      assert.equal(await page.locator('#friend-launch').isVisible(), false);
    }
    const reloaded = await open();
    await reloaded.reload();
    assert.ok(!(await status(reloaded)).channels.includes('pi:nativeLaunch'));
    assert.equal(await reloaded.locator('#friend-launch').isVisible(), false);
  });
});
