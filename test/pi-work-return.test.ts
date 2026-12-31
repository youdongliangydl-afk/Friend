import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// Mount the real app in an offline origin. Only host IPC is synthetic. Gate the
// first post-create snapshot and the second creation independently of React timing.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('Work returns to the last visible selection after delayed session creation', {
  skip: executablePath ? false : 'Set FRIEND_STYLE_BROWSER to a local Chrome executable',
}, async t => {
  const { outputFiles } = await build({
    entryPoints: { renderer: 'src/pi/renderer/main.tsx' }, write: false, outdir: 'in-memory',
    jsx: 'automatic', bundle: true, platform: 'browser', format: 'esm', splitting: true, minify: true,
    define: { 'process.env.NODE_ENV': '"production"', __FRIEND_VERSION__: '"test"', __PI_VERSION__: '"test"' },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
  });
  const assets = new Map(outputFiles.map(file => ['/' + basename(file.path), Buffer.from(file.contents)]));
  assets.set('/', readFileSync('src/pi/renderer/index.html'));
  assets.set('/friend.svg', readFileSync('build/icon.svg'));
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());

  for (const { scenario, project, model, sidebar } of [
    { scenario: 'no model', project: false, model: false, sidebar: false },
    { scenario: 'temporary with model', project: false, model: true, sidebar: false },
    { scenario: 'project with model', project: true, model: true, sidebar: false },
    { scenario: 'temporary via first message', project: false, model: true, sidebar: true },
    { scenario: 'project via first message', project: true, model: true, sidebar: true },
  ]) {
    await t.test(scenario, async t => {
      const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1312, height: 880 } });
      t.after(() => page.close());
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on('pageerror', error => { errors.push(error.message); t.diagnostic(error.message); });
      await page.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url());
        const body = assets.get(pathname);
        if (origin !== 'https://friend.invalid' || !body) return route.abort();
        const contentType = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css'
          : pathname.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript';
        return route.fulfill({ contentType, body });
      });
      await page.addInitScript({ content: `
        const model = ${model}, project = ${project};
        const now = Date.now();
        const chat = (id, workspace) => ({
          id, kind: 'chat', title: '新会话', pinned: false, archived: false, created: now, updated: now, status: 'idle',
          workspace: workspace || '/synthetic/temp/' + id, temporary: !workspace, permission: 'ask',
          agentMode: 'ptc', model: model ? 'mock' : '', profileId: model ? 'mock' : undefined
        });
        const sessions = [chat('A', project && '/synthetic/project'), { ...chat('P', '/synthetic/p'), kind: 'assistant' }];
        const get = id => sessions.find(s => s.id === id);
        window.isTemporary = id => get(id).temporary;
        const settings = {
          profiles: model ? [{ id: 'mock', model: 'mock', provider: 'openai-compatible', active: true }] : [],
          defaultMode: 'steer', permission: 'ask', webProvider: 'none', webConfigured: false,
          resources: { skills: [], servers: [] }, desktop: { startupView: 'last', assistantEnabled: true }
        };
        const listeners = new Set();
        const snapshotGate = new Promise(resolve => window.releaseSnapshot = resolve);
        window.actions = [];
        window.sent = [];
        window.progress = status => {
          Object.assign(get('A'), { status, lastReplyId: status === 'idle' ? 'done' : undefined });
          for (const listener of listeners) listener('A');
        };
        window.friendPi = {
          openSession: () => () => {}, navigate: () => () => {}, companionChanged: () => () => {},
          workVoiceEvent: () => () => {}, workVoice: async ({op}) => { if (op !== 'select') window.actions.push(op) },
          wallpaper: async () => ({ current: null, draft: null }),
          syncCaptures: async () => ({}), prepareSession: async () => {}, conversationSources: async () => [],
          changed: cb => { listeners.add(cb); return () => listeners.delete(cb) },
          personalTasks: async () => ({ count: 0, decisions: [] }),
          assistantWork: async () => ({ ownerId: 'P', projectId: 'project', items: [] }),
          companion: async () => ({
            owner: 'P', revision: 0, profiles: [], used: 0, goals: [], alerts: [], preparations: [],
            prefs: { welcome: 'skipped', focus: [], exclude: [], modelGrants: {}, apps: [],
              grants: Object.fromEntries(['work','calendar','files','mail','browser','lark'].map(key => [key, { enabled: false }])) }
          }),
          snapshot: async () => {
            if (get('B')) {
              window.snapshotRequested = true;
              await snapshotGate;
            }
            return structuredClone({ sessions, assistantId: 'P', settings, tasks: [], terminalTasks: [], chatSchedules: [],
              capabilities: [], modes: [{ id: 'ptc', base: 'ptc', name: 'PTC 模式', version: 1 }] });
          },
          view: async id => structuredClone({
            session: get(id), queue: [], delta: '', pending: [], tools: [],
            messages: get(id).lastReplyId ? [{ id: 'done', role: 'assistant', text: '后台任务已完成', at: now }] : []
          }),
          act: async action => {
            window.actions.push(action.type);
            if (${sidebar} && action.type === 'update' && action.patch.profileId === 'mock') return {};
            if (${sidebar} && action.type === 'send') {
              window.sent.push([action.id, action.text]);
              return {};
            }
            if (action.type !== 'new' || !action.fromWork) throw Error('Unexpected action');
            const id = get('B') ? 'C' : 'B';
            if (id === 'C') await new Promise(resolve => window.releaseCreation = resolve);
            sessions.push(chat(id, action.workspace));
            return { id };
          },
          saveDraft: async (id, input) => {
            Object.assign(get(id), { draft: input.draft, draftRevision: input.revision + 1 });
            return { ...input, status: 'current', revision: input.revision + 1, missing: 0, attachments: [] };
          }
        };
      ` });
      await page.goto('https://friend.invalid/');
      const button = (name: string) => page.getByRole('button', { name, exact: true }).first();
      const mode = (name: string) => page.locator('.pi-product-mode button').filter({ hasText: name }).first().click();
      const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
      const chat = (id: string) => page.locator('.pi-chat-area[data-visible-session="' + id + '"]').waitFor();
      const work = async (id: string, text: string) => {
        await chat(id);
        assert.equal(await page.locator('.pi-session-row.is-active').getAttribute('data-session-id'), id);
        assert.equal(await input.inputValue(), text);
        assert.equal(await page.evaluate(() => JSON.parse(localStorage['friend-pi-product-mode']).workSession), id);
      };
      // The schedule directory still creates an ordinary Work session immediately,
      // before its first snapshot. Close the editor without saving any schedule.
      const createNow = async () => {
        await button('定时任务').click();
        await button('新建定时').click();
        await page.getByRole('dialog', { name: '新建定时' }).getByRole('button', { name: '新建会话' }).click();
      };
      const startDraft = async (text: string, inProject = false) => {
        await button(inProject ? '新建项目会话 project' : '新建会话').click();
        assert.equal(await page.getByLabel('所属项目', { exact: true }).inputValue(), inProject ? '/synthetic/project' : '');
        await input.fill(text);
        await button('发送').click();
      };
      if (!model) await button('稍后设置').click();
      await chat('A');
      await mode('Personal');
      await chat('P');
      await input.fill('个人草稿');
      await mode('Work');
      await work('A', '');
      if (!model) {
        await startDraft('未配置模型');
        await button('稍后设置').click();
        assert.equal(await input.inputValue(), '未配置模型');
        assert.deepEqual(await page.evaluate('window.actions'), []);
        await input.press('Escape');
        await work('A', '');
      }
      if (sidebar) {
        // First-message creation waits for the snapshot before selecting B.
        await startDraft('开始 B', project);
        await page.waitForFunction('window.snapshotRequested');
        assert.equal(await page.evaluate(() => localStorage['friend-pi-session']), 'A');
      } else {
        await createNow();
        await page.waitForFunction(() => localStorage['friend-pi-session'] === 'B');
      }
      await page.evaluate('window.releaseSnapshot()');
      if (!sidebar) await button('关闭日程').click();
      await chat('B');
      assert.equal(await page.evaluate("window.isTemporary('B')"), !project);
      await input.fill('工作草稿');
      await mode('Personal');
      await chat('P');
      assert.equal(await input.inputValue(), '个人草稿');
      await mode('Work');
      await work('B', '工作草稿');

      // A late new-session response may add a row but must not take focus from A.
      if (sidebar) await startDraft('开始 C');
      else await createNow();
      await page.waitForFunction('!!window.releaseCreation');
      await page.locator('.pi-session-row[data-session-id="A"] > button').first().click();
      await work('A', '');
      await page.evaluate('window.releaseCreation()');
      await page.locator('.pi-session-row[data-session-id="C"]').waitFor();
      await work('A', '');
      await input.fill('另一份工作草稿');
      if (model) {
        await page.evaluate("window.progress('running')");
        await page.locator('.pi-session-row.is-active button[aria-description*="正在执行"]').waitFor();
      }
      await mode('Personal');
      await chat('P');
      if (model) await page.evaluate("window.progress('idle')");
      assert.equal(await input.inputValue(), '个人草稿');
      await mode('Work');
      await work('A', '另一份工作草稿');
      if (model) await page.getByText('后台任务已完成', { exact: true }).first().waitFor();
      await page.locator('.pi-session-row[data-session-id="B"] > button').first().click();
      await work('B', '工作草稿');
      assert.deepEqual(await page.evaluate('window.actions'), sidebar
        ? ['new', 'update', 'send', 'new', 'update', 'send'] : ['new', 'new']);
      assert.deepEqual(await page.evaluate('window.sent'), sidebar ? [['B', '开始 B'], ['C', '开始 C']] : []);
      assert.deepEqual(errors, []);
    });
  }
});
