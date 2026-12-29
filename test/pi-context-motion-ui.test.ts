import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { contextUsage } from '../src/pi/context-usage';
import { latestCompaction } from '../src/pi/engine-history';
import type { Session, View } from '../src/pi/shared';

// Use the same branch projections as a real receipt. In particular the gap
// after compaction has a cache reading but no measured context window.
const binding = { model: 'fixture', service: 'fixture', limit: 128000 };
const timestamp = '2026-01-01T00:00:00Z';
function reply(percent: number, parentId: string | null = null): SessionEntry {
  const totalTokens = binding.limit * percent / 100;
  const output = 200 + totalTokens % 100;
  const input = totalTokens - output;
  const cacheRead = input / 100 * 87;
  const message = {
    role: 'assistant' as const, model: binding.model, provider: 'fixture', api: 'openai-completions' as const,
    timestamp: 0, stopReason: 'stop' as const, content: [],
    usage: { input: input - cacheRead, cacheRead, cacheWrite: 0, output, totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    forestContext: { ...binding, complete: true, cacheReported: true },
  };
  return { type: 'message', id: String(percent), parentId, timestamp, message };
}
function project(...rows: SessionEntry[]) {
  return { contextUsage: contextUsage(rows, binding), compaction: latestCompaction(rows) };
}
const before = reply(82);
const compacted: SessionEntry[] = [
  before,
  { type: 'compaction', id: 'c', parentId: before.id, timestamp, summary: 'short',
    firstKeptEntryId: before.id, tokensBefore: 104960 },
  { type: 'custom', id: 'm', parentId: 'c', timestamp, customType: 'forest-compaction',
    data: { compactionId: 'c', reason: 'manual' } },
];
const high = project(before), gap = project(...compacted), low = project(...compacted, reply(18, 'm'));

type Paint = { fraction?: number; halo: number; star: boolean; compressing: boolean };
const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('context ring paints the active model and one measured compression, then releases its frames', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the offline renderer', timeout: 60000,
}, async t => {
  const bundle = await build({
    write: false, outdir: 'virtual', bundle: true, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import './app.css';
      import { ContextUsage } from './ContextUsage';

      // Observe actual Canvas calls, keeping native drawing, clipping and pixels.
      // The inner arc closes the measured sector. The star uses curved points.
      window.paints = [];
      const proto = CanvasRenderingContext2D.prototype;
      const { clearRect, arc, quadraticCurveTo } = proto;
      let frame;
      proto.clearRect = function(...args) {
        if (this.canvas.matches('.cu-aurora')) {
          frame = { star: false, halo: 0, compressing: this.canvas.parentElement?.dataset.compressing === 'true' };
          window.paints.push(frame);
        }
        return clearRect.apply(this, args);
      };
      proto.arc = function(x, y, r, start, end, reverse) {
        if (frame && this.canvas.matches('.cu-aurora')) {
          if (reverse) frame.fraction = Number(((start - end) / (Math.PI * 2)).toFixed(12));
          else if (frame.fraction && !x && !y) frame.halo = Math.max(frame.halo, r);
        }
        return arc.apply(this, arguments);
      };
      proto.quadraticCurveTo = function(...args) {
        if (frame && this.canvas.matches('.cu-aurora')) frame.star = true;
        return quadraticCurveTo.apply(this, args);
      };
      const root = createRoot(document.getElementById('root'));
      window.draw = view => flushSync(() => root.render(view ? <ContextUsage view={view}/> : null));
      window.calls = [];
      window.friendPi = new Proxy({}, { get: (_, name) => () => window.calls.push(String(name)) });
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', deviceScaleFactor: 2,
    viewport: { width: 500, height: 640 }, reducedMotion: 'no-preference' });
  page.setDefaultTimeout(3000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => errors.push(r.url()));
  await page.setContent('<!doctype html><html lang="zh-CN"><body><button id="previous">前一项</button><div id="root" style="position:fixed;left:210px;top:530px"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  // Step the browser clock so a slow runner cannot skip the intermediate arc.
  const time = Date.parse(timestamp);
  await page.clock.install({time});
  await page.clock.pauseAt(time + 10000);
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const ring = page.locator('button.cu-ring');
  const canvas = ring.locator('canvas.cu-aurora[data-painted]');
  const tip = page.getByRole('tooltip');
  const dialog = page.getByRole('dialog', {name: '上下文详情'});
  const session = {id: 'personal', kind: 'assistant', profileId: 'primary', model: binding.model, status: 'idle'};
  async function draw(data: Partial<Omit<View, 'session'>>, options: Partial<Session> = {}) {
    await page.evaluate(view => Reflect.get(window, 'draw')(view), {
      session: {...session, ...options}, delta: '', pending: [], tools: [], ...data,
    });
  }
  const paints = (): Promise<Paint[]> => page.evaluate(() => Reflect.get(window, 'paints'));
  const last = async () => (await paints()).at(-1)!;
  const pixels = () => canvas.evaluate(el => (el as HTMLCanvasElement).toDataURL());
  const unmount = () => page.evaluate(() => Reflect.get(window, 'draw')(null));
  async function stopped() {
    const n = (await paints()).length;
    await page.clock.runFor(500);
    assert.equal((await paints()).length, n, 'unexpected redraw');
  }
  await draw(high);
  await canvas.waitFor();
  const first = await pixels();
  await page.clock.runFor(240);
  assert.ok(await pixels() !== first, 'idle aurora should move');
  assert.equal((await last()).fraction, 0.82);

  // Zero, full and missing windows remain distinct. A known zero has a
  // continuous track, an unknown value has a dashed one, neither has a star.
  const busy = {id: 'boundary', status: 'running'} as const;
  await draw({ modelActive: true, contextUsage: {window: {tokens: 0, limit: binding.limit}} }, busy);
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 0%，缓存命中率 未知');
  assert.equal(await ring.innerText(), '—');
  assert.equal((await last()).star, false);
  const emptyTrack = await pixels();
  await stopped();
  await draw({ modelActive: true, contextUsage: {cache: {read: 10, input: 10, samples: 1, missing: 0}} }, busy);
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 未知，缓存命中率 100.0%');
  assert.equal(await ring.innerText(), '100.0');
  assert.equal((await last()).star, false);
  assert.ok(await pixels() !== emptyTrack);
  await stopped();
  await draw({ modelActive: true, contextUsage: {
    window: {tokens: binding.limit, limit: binding.limit}, cache: {read: 0, input: 10, samples: 1, missing: 0},
  } }, busy);
  assert.equal((await last()).fraction, 1);
  assert.equal((await last()).star, true);
  assert.equal(await ring.innerText(), '0.0');

  // Personal suppresses the response text. A tool, an approval and a paused
  // turn are not assistant streams, even if an earlier activity bit lingers.
  for (const mode of [{ kind: 'assistant', id: 'personal' }, { kind: 'chat', id: 'work' }] as const) {
    const running = { ...mode, status: 'running' } as const;
    const active = { ...high, modelActive: true, delta: '' };
    await draw(active, running);
    await page.clock.runFor(100);
    assert.equal(await ring.getAttribute('data-working'), 'true');
    assert.equal((await last()).star, true);
    await draw({ ...high, modelActive: false, tools: ['read'] }, running);
    assert.equal((await last()).star, false);
    const pending: View['pending'] = [{id: '1', kind: 'approval', title: '待确认', detail: ''}];
    await draw({ ...high, modelActive: false, pending }, running);
    assert.equal(await ring.getAttribute('data-working'), null);
    // Personal's shared pending list can contain a child approval while
    // Personal's own model continues. Work shows only its own approvals.
    await draw({ ...active, pending }, running);
    assert.equal(await ring.getAttribute('data-working'), mode.kind === 'assistant' ? 'true' : null);
    for (const status of ['waiting', 'interrupted', 'failed', 'idle'] as const) {
      await draw(active, running);
      assert.equal((await last()).star, true);
      await draw(active, { ...mode, status });
      assert.equal(await ring.getAttribute('data-working'), null);
      assert.equal((await last()).star, false);
    }
  }

  await draw(high);
  await draw(gap);
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 未知，缓存命中率 87.0%');
  assert.equal((await last()).fraction, undefined);
  assert.equal((await paints()).some(p => p.compressing), false);
  await stopped();
  const start = (await paints()).length;
  await draw(low);
  assert.equal(await ring.getAttribute('data-compressing'), 'true');
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 18%，缓存命中率 87.0%');
  await page.clock.runFor(320);
  await draw(low);
  await page.clock.runFor(700);
  assert.equal(await ring.getAttribute('data-compressing'), null);
  const trace = (await paints()).slice(start);
  assert.equal(trace[0].fraction, 0.82);
  assert.equal(trace.at(-1)?.fraction, 0.18);
  assert.ok(trace.some(p => p.fraction! < 0.8 && p.fraction! > 0.2));
  assert.ok(trace.every((p, i) => !i || p.fraction! <= trace[i - 1].fraction!), 'one smooth retraction');
  assert.ok(Math.max(...trace.map(p => p.halo)) > trace[0].halo, 'outward ripple');

  // Ordinary decreases, context edits, session/profile changes and restoring a
  // historical summary all stay steady, including remounting after a toggle.
  const steady = (await paints()).length;
  await draw({ ...high, compaction: low.compaction });
  await draw(low);
  await draw(high, { id: 'other' });
  await draw(low);
  await draw(high, { profileId: 'other' });
  await draw(low);
  await draw(high, { model: 'other' });
  await draw(low);
  await unmount();
  await draw(low);
  await canvas.waitFor();
  await draw(high, {id: 'edited'});
  await draw(project(before, {type: 'context_edit', timestamp, id: 'e', parentId: before.id,
    targetId: before.id, replacement: null}), {id: 'edited'});
  await draw(project(reply(8)), {id: 'edited'});
  assert.equal((await paints()).slice(steady).some(p => p.compressing), false);
  assert.equal((await last()).fraction, 0.08);

  // No animation loop in reduced motion, but focus and hover still brighten
  // the measured arc. Escape closes one layer and returns keyboard focus.
  async function changeMotion(reducedMotion: 'reduce' | 'no-preference') {
    // Chromium delivers native media changes asynchronously, outside the page clock.
    await page.evaluate(() => {
      const media = matchMedia('(prefers-reduced-motion: reduce)');
      Reflect.set(window, 'mediaChanged', new Promise<void>(resolve =>
        media.addEventListener('change', () => resolve(), {once: true})));
    });
    await page.emulateMedia({reducedMotion});
    await page.evaluate(() => Reflect.get(window, 'mediaChanged'));
  }
  await changeMotion('reduce');
  await page.clock.runFor(64);
  await stopped();
  const quiet = await pixels();
  await ring.hover();
  await tip.waitFor();
  assert.deepEqual(await tip.locator('span').allTextContents(), ['上下文窗口', '8%', '缓存命中率', '87.0%']);
  assert.ok(await pixels() !== quiet);
  await stopped();
  await ring.click();
  await dialog.getByText('还剩 92% 可用 · 117,760 Token').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  assert.ok(await ring.evaluate(el => document.activeElement === el));
  await page.mouse.move(0, 0);
  await page.locator('#previous').focus();
  await page.keyboard.press('Tab');
  await tip.waitFor();
  assert.ok(await ring.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
  assert.ok(await pixels() !== quiet);
  await page.keyboard.press('Escape');
  await tip.waitFor({state: 'hidden'});
  assert.ok(await pixels() === quiet);
  await draw(high);
  await draw(gap);
  await draw({ ...low, modelActive: true }, { status: 'running' });
  assert.equal((await last()).star, false);
  await stopped();
  await changeMotion('no-preference');
  await page.clock.runFor(250);
  assert.equal((await last()).star, true);
  assert.equal((await last()).fraction, 0.18);
  assert.equal((await paints()).slice(steady).some(p => p.compressing), false);

  // Let the browser really move the button out of and back into the viewport.
  async function move(visible: boolean) {
    await ring.evaluate((el, visible) => new Promise<void>(resolve => {
      (el as HTMLElement).style.transform = visible ? '' : 'translateX(-800px)';
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting === visible) { observer.disconnect(); resolve(); }
      });
      observer.observe(el);
    }), visible);
  }
  await move(false);
  await stopped();
  const hidden = (await paints()).length;
  const other = {id: 'offscreen', status: 'running'} as const;
  await draw(high, other);
  await draw(gap, other);
  await draw({...low, modelActive: true}, other);
  await stopped();
  assert.equal((await paints()).length, hidden);
  await move(true);
  await page.clock.runFor(200);
  const resumed = (await paints()).slice(hidden);
  assert.ok(resumed.length > 1);
  assert.ok(resumed.every(p => !p.compressing && p.fraction === 0.18 && p.star), 'no replay on return');
  // A window can be visible while another one owns focus. Drive the
  // independent signals without asking the desktop to switch applications.
  const focusWindow = (focused: boolean) => page.evaluate(focused => {
    Object.defineProperty(document, 'hasFocus', {configurable: true, value: Boolean.bind(null, focused)});
    window.dispatchEvent(new Event(focused ? 'focus' : 'blur'));
  }, focused);
  const hideWindow = (hidden: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: hidden});
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  for (const kind of ['chat', 'assistant'] as const) {
    const current = { kind, id: 'background-' + kind, status: 'running' } as const;
    const active = { ...high, modelActive: true };
    await unmount();
    await focusWindow(false);
    await draw(active, current);
    await canvas.waitFor();
    assert.equal((await last()).star, false, 'initially unfocused');
    await stopped();
    await focusWindow(true);
    assert.equal((await last()).star, true);
    await focusWindow(false);
    assert.equal((await last()).star, false);
    const snapshot = (await paints()).length;
    await draw({ ...high, modelActive: false, tools: ['read'] }, current);
    await draw(active, current);
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.clock.runFor(5000);
    assert.equal((await paints()).length, snapshot, 'no paint for identical inactive pixels');
    await draw(gap, current);
    assert.equal((await last()).fraction, undefined);
    await focusWindow(true);
    await draw(low, current);
    assert.equal((await last()).compressing, false, 'no late pulse for a background summary');
    assert.equal((await last()).fraction, 0.18);
    await focusWindow(false);
    const idle = (await paints()).length;
    await page.clock.runFor(2200);
    assert.equal((await paints()).length, idle);
    await hideWindow(true);
    const replacement = { ...current, id: 'replacement-' + kind };
    await draw(active, replacement);
    assert.equal((await paints()).length, idle);
    await hideWindow(false);
    assert.equal((await last()).fraction, 0.82);
    assert.equal((await last()).star, false);
    await stopped();
    await draw({ ...high, modelActive: false, tools: ['read'] }, replacement);
    await focusWindow(true);
    assert.equal((await last()).star, false, 'tool execution superseded the earlier generation');
    await draw(gap, replacement);
    await draw(low, replacement);
    assert.equal((await last()).compressing, true);
    await page.clock.runFor(100);
    await focusWindow(false);
    assert.equal(await ring.getAttribute('data-compressing'), null);
    assert.equal((await last()).fraction, 0.18, 'blur commits the latest arc');
    await stopped();
    const settled = (await paints()).length;
    await focusWindow(true);
    await page.clock.runFor(160);
    const restored = (await paints()).slice(settled);
    assert.ok(restored.length > 1 && restored.every(p => !p.compressing && p.fraction === 0.18));
  }
  await unmount();
  const closed = (await paints()).length;
  await focusWindow(false);
  await focusWindow(true);
  await changeMotion('reduce');
  await page.evaluate(() => { document.documentElement.dataset.appearancePeriod = 'dark'; });
  await stopped();
  assert.equal((await paints()).length, closed);
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'calls')), []);
  assert.deepEqual(errors, []);
});
