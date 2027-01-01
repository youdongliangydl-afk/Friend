import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { BotAction } from '../src/pi/bots-contract';
import type { Bridge, DraftSave, Session, Snapshot } from '../src/pi/shared';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const origin = 'https://fixture.invalid/';
const draft = '两种模式切换时保留这一句';

const work = (id: string, title: string): Session => ({
  id, title, kind: 'chat', workspace: '/fixtures/' + id, created: 1, updated: 1,
  model: 'fixture', permission: 'ask', pinned: false, archived: false, status: 'idle',
});
const snapshot: Snapshot = {
  sessions: [work('active', '当前工作会话'), work('other', '另一条工作会话'),
    { ...work('owner', '个人主对话'), kind: 'assistant' }],
  assistantId: 'owner', tasks: [],
  settings: {
    defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: origin, locked: false, active: true }],
  },
};

test('the isolated renderer keeps native Work selection and drafts while Bots owns the visible surface', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run the offline renderer', timeout: 60_000,
}, async t => {
  const bundle = await build({
    write: false, outdir: 'output', bundle: true, jsx: 'automatic', target: 'chrome138', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"', __FRIEND_VERSION__: '"fixture"', __PI_VERSION__: '"fixture"' },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    entryPoints: { renderer: 'src/pi/renderer/main.tsx' },
  });
  const css = bundle.outputFiles.find(file => file.path.endsWith('/renderer.css'))!.text;
  const js = bundle.outputFiles.find(file => file.path.endsWith('/renderer.js'))!.text;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 920, height: 700 } });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => {
    errors.push(error.message);
    t.diagnostic(error.message);
  });
  await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === origin
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }) : route.abort());
  await page.goto(origin);
  // The Node test loader adds name decorators to functions sent through evaluate.
  await page.addScriptTag({ content: 'globalThis.__name = function (fn) { return fn; };' });
  await page.evaluate((source) => {
    const changeListeners = new Set<(id?: string) => void>();
    let openSession: (id: string) => void;
    let navigate: Parameters<Bridge['navigate']>[0];
    let failInitial = true;
    const count = { botReads: 0, botSubs: 0, views: 0, snapshots: 0, actions: 0 };
    const fixture = {
      count,
      ordinaryReply() {
        source.sessions[0].lastReplyId = 'while-in-bots';
        for (const listener of changeListeners) listener('active');
        window.dispatchEvent(new Event('focus'));
      },
      otherSession() { openSession('other'); },
      preferences() { navigate('settings'); },
      personal() { navigate('assistant'); },
    };
    Object.defineProperty(window, 'botsModeFixture', { value: fixture });
    Object.defineProperty(window, 'friendPi', { value: {
      snapshot: async () => { count.snapshots++; return structuredClone(source); },
      view: async (id: string) => {
        count.views++;
        return { session: structuredClone(source.sessions.find(session => session.id === id)),
          messages: [], pending: [], queue: [], tools: [], delta: '' };
      },
      act: async () => { count.actions++; return { id: 'owner' }; },
      changed: (callback: (id?: string) => void) => {
        changeListeners.add(callback);
        return () => changeListeners.delete(callback);
      },
      openSession: (callback: typeof openSession) => { openSession = callback; return () => {}; },
      navigate: (callback: typeof navigate) => { navigate = callback; return () => {}; },
      companionChanged: () => () => {},
      personalTasks: async () => ({ count: 2, decisions: [] }),
      prepareSession: async () => {},
      wallpaper: async () => undefined,
      loginItem: async () => ({ enabled: false }),
      doroMac: async () => ({}),
      syncCaptures: async () => ({}),
      saveDraft: async (id: string, data: DraftSave) => {
        const session = source.sessions.find(item => item.id === id)!;
        session.draft = data.draft;
        session.draftRevision = (session.draftRevision ?? 0) + 1;
        return { status: 'current', revision: session.draftRevision, draft: data.draft, attachments: [], missing: 0 };
      },
      workVoice: async () => ({}),
      workVoiceEvent: () => () => {},
      bots: async (action: BotAction) => {
        if (action.type !== 'snapshot') throw Error('unexpected action');
        count.botReads++;
        if (failInitial) {
          failInitial = false;
          throw Error('initial snapshot fault');
        }
        return { state: { revision: 1, bots: [], groups: [],
          memories: { items: [], allowed: { personal: false, work: false, bots: true } } } };
      },
      botsChanged: () => { count.botSubs++; return () => { count.botSubs--; }; },
    } });
    localStorage.setItem('friend-pi-session', 'active');
    localStorage.setItem('friend-pi-product-mode', JSON.stringify({ mode: 'work', workSession: 'active' }));
    localStorage.setItem('friend:sidebar-width-v1', '218');
  }, snapshot);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  const counts = () => page.evaluate(() => Reflect.get(window, 'botsModeFixture').count) as Promise<{
    botReads: number; botSubs: number; views: number; snapshots: number; actions: number;
  }>;
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.waitFor();
  const old = await counts();
  assert.equal(old.botReads, 0);
  assert.equal(old.botSubs, 0);
  await input.fill(draft);
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await page.getByRole('button', { name: '当前会话操作', exact: true }).click();
  await page.getByRole('button', { name: 'Bots', exact: true }).click();
  await page.getByText('无法载入 Bots', { exact: false }).waitFor();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.locator('.bots-library').waitFor();
  assert.equal(await page.locator('.pi-app[data-bots] .pi-product-mode-option[aria-pressed=true]').innerText(), 'Bots');
  assert.equal(await page.locator('.pi-app[data-bots] .pi-sidebar').evaluate(el => el.getBoundingClientRect().width), 218);
  assert.equal(await page.getByText('当前工作会话', { exact: true }).count(), 0);
  assert.equal((await counts()).botSubs, 1);

  const before = await counts();
  await page.evaluate(() => {
    const fixture = Reflect.get(window, 'botsModeFixture');
    fixture.otherSession();
    fixture.ordinaryReply();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', metaKey: true, bubbles: true }));
  });
  await page.waitForFunction(previous => Reflect.get(window, 'botsModeFixture').count.snapshots > previous, before.snapshots);
  assert.equal((await counts()).views, before.views);
  assert.equal((await counts()).actions, before.actions);
  assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'active');
  assert.doesNotMatch(await page.evaluate(() => localStorage.getItem('friend:seen-replies') ?? ''), /while-in-bots/);

  await page.evaluate(() => Reflect.get(window, 'botsModeFixture').preferences());
  await page.locator('.pi-preferences').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.pi-preferences').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await page.getByRole('button', { name: 'Work Agent', exact: true }).click();
  await input.waitFor();
  assert.equal(await input.inputValue(), draft);
  assert.equal(await page.locator('.pi-app.pi-sidebar-hidden:not([data-bots])').count(), 1);
  assert.equal((await counts()).botSubs, 0);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('friend-pi-product-mode')!).mode), 'work');

  await page.evaluate(() => Reflect.get(window, 'botsModeFixture').personal());
  await page.locator('.pi-app[data-workspace-mode=personal]').waitFor();
  await page.waitForFunction(() => localStorage.getItem('friend-pi-session') === 'owner');
  await page.getByRole('button', { name: 'Bots', exact: true }).click();
  await page.locator('.bots-library').waitFor();
  await page.getByRole('button', { name: /^Personal Agent/ }).click();
  await page.locator('.pi-app[data-workspace-mode=personal]').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'owner');
  await page.getByRole('button', { name: 'Work Agent', exact: true }).click();
  await input.waitFor();
  assert.equal(await input.inputValue(), draft);
  assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'active');
  assert.deepEqual(errors, []);
});
