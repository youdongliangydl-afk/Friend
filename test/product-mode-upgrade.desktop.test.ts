import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { Bridge, DraftSave, Session, Snapshot } from '../src/pi/shared';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const origin = 'https://fixture.invalid/';
const workDraft = '工作会话的原草稿';
const personalDraft = 'Personal 主对话的草稿';

const work = (id: string, title: string): Session => ({
  id, title, kind: 'chat', workspace: '/fixtures/' + id, created: 1, updated: 1,
  model: 'fixture', permission: 'ask', pinned: false, archived: false, status: 'idle',
});
const snapshot: Snapshot = {
  sessions: [
    { ...work('active', '当前工作会话'), draft: workDraft, draftRevision: 1 },
    work('other', '另一条工作会话'),
    { ...work('owner', '个人主对话'), kind: 'assistant', draft: personalDraft, draftRevision: 1 },
  ],
  assistantId: 'owner', tasks: [],
  settings: {
    defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: origin, locked: false, active: true }],
  },
};

test('a legacy workspace marker leaves Personal and Work selection and drafts intact', {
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

  async function openRenderer(mode: 'work' | 'personal') {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 920, height: 700 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5_000);
    await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }) : route.abort());
    await page.goto(origin);
    await page.addScriptTag({ content: 'globalThis.__name = function (fn) { return fn; };' });
    await page.evaluate(({ source, mode }) => {
      const changeListeners = new Set<(id?: string) => void>();
      const retiredCalls: string[] = [];
      const actions: Parameters<Bridge['act']>[0][] = [];
      let openSession: (id: string) => void;
      let navigate: Parameters<Bridge['navigate']>[0];
      let savedDrafts = 0;
      Object.defineProperty(window, 'modeFixture', { value: {
        retiredCalls, actions, savedDrafts: () => savedDrafts,
        otherSession: () => openSession('other'),
        preferences: () => navigate('settings'),
        personal: () => navigate('assistant'),
      } });
      const bridge = {
        snapshot: async () => structuredClone(source),
        view: async (id: string) => {
          const session = source.sessions.find(session => session.id === id);
          if (!session) throw Error('Unexpected session: ' + id);
          return { session: structuredClone(session), messages: [], pending: [], queue: [], tools: [], delta: '' };
        },
        act: async (action: Parameters<Bridge['act']>[0]) => { actions.push(action); return {}; },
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
          savedDrafts++;
          return { status: 'current', revision: session.draftRevision, draft: data.draft, attachments: [], missing: 0 };
        },
        workVoice: async () => ({}),
        workVoiceEvent: () => () => {},
      };
      // Emulate a previous launcher exposing both retired preload methods.
      for (const method of ['bots', 'botsChanged']) {
        Object.defineProperty(bridge, method, { get() {
          retiredCalls.push(method);
          return () => { throw Error('Unexpected retired preload method: ' + method); };
        } });
      }
      Object.defineProperty(window, 'friendPi', { value: bridge });
      localStorage.setItem('friend-pi-bots-open', 'true');
      localStorage.setItem('friend-pi-session', mode === 'work' ? 'active' : 'owner');
      localStorage.setItem('friend-pi-product-mode', JSON.stringify({ mode, workSession: 'active' }));
      localStorage.setItem('friend:sidebar-width-v1', '218');
    }, { source: snapshot, mode });
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: js });

    const input = page.getByRole('textbox', { name: '输入消息', exact: true });
    const entry = (name: string) => page.getByRole('button', { name: new RegExp('^' + name + ' Agent') });
    const activeShell = (mode: string) => page.locator('.pi-app[data-workspace-mode=' + mode + ']');
    await activeShell(mode).waitFor();
    await input.waitFor();
    assert.equal(await activeShell(mode).locator('.pi-product-mode-option').count(), 2);
    assert.equal(await entry(mode === 'work' ? 'Work' : 'Personal').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: 'Bots', exact: true }).count(), 0);
    return { page, errors, input, entry, activeShell };
  }

  await t.test('resumes the Work session and uses native navigation with either sidebar state', async () => {
    const { page, errors, input, entry, activeShell } = await openRenderer('work');
    assert.equal(await input.inputValue(), workDraft);
    const nextDraft = workDraft + '，切换后继续修改';
    await input.fill(nextDraft);
    await page.waitForFunction(() => Reflect.get(window, 'modeFixture').savedDrafts() > 0);
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: '当前会话操作', exact: true }).click();
    await entry('Personal').click();
    await activeShell('personal').waitFor();
    await page.waitForFunction(() => localStorage.getItem('friend-pi-session') === 'owner');
    await input.waitFor();
    assert.equal(await input.inputValue(), personalDraft);

    await page.evaluate(() => Reflect.get(window, 'modeFixture').otherSession());
    assert.equal(await input.inputValue(), personalDraft);
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'owner');

    await page.evaluate(() => Reflect.get(window, 'modeFixture').preferences());
    await page.locator('.pi-preferences').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.pi-preferences').waitFor({ state: 'hidden' });
    await entry('Work').click();
    await activeShell('work').waitFor();
    await input.waitFor();
    assert.equal(await input.inputValue(), nextDraft);
    assert.equal(await activeShell('work').evaluate(el => el.classList.contains('pi-sidebar-hidden')), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'active');

    await page.evaluate(() => Reflect.get(window, 'modeFixture').otherSession());
    await page.waitForFunction(() => localStorage.getItem('friend-pi-session') === 'other');
    await page.evaluate(() => Reflect.get(window, 'modeFixture').personal());
    await activeShell('personal').waitFor();
    await page.waitForFunction(() => localStorage.getItem('friend-pi-session') === 'owner');
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'modeFixture').retiredCalls), []);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('resumes Personal with a separate stored Work destination', async () => {
    const { page, errors, input, entry, activeShell } = await openRenderer('personal');
    assert.equal(await input.inputValue(), personalDraft);
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'owner');
    await entry('Work').click();
    await activeShell('work').waitFor();
    await input.waitFor();
    assert.equal(await input.inputValue(), workDraft);
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-pi-session')), 'active');
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'modeFixture').retiredCalls), []);
    assert.deepEqual(errors, []);
    await page.close();
  });
});
