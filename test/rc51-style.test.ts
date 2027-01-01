import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { builtinModes } from '../src/pi/mode-types';
import { desktopPrefs } from '../src/pi/preferences';
import type { Settings, View } from '../src/pi/shared';
import { workTab } from '../src/pi/renderer/workspace-tabs';

const renderer = new URL('../src/pi/renderer/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, renderer), 'utf8');
const css = new Set<string>();
const styles = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.css')) return next(url, context);
    css.add(url);
    return { format: 'module', source: '', shortCircuit: true };
  },
});
const { Composer } = await import('../src/pi/renderer/Composer');
const { Conversation } = await import('../src/pi/renderer/Conversation');
const { ProductModeSwitch } = await import('../src/pi/renderer/ProductModeSwitch');
const { Workbench } = await import('../src/pi/renderer/Workbench');
const { WorkspaceTabs } = await import('../src/pi/renderer/WorkspaceTabs');
const { FriendMark } = await import('../src/pi/renderer/FriendMark');
const { ChatTabs } = await import('../src/pi/renderer/TraceView');
const { ModePicker } = await import('../src/pi/renderer/ModePicker');
const { SessionRolePicker } = await import('../src/pi/renderer/SessionRolePicker');
const { GlobalSearch } = await import('../src/pi/renderer/GlobalSearch');
const executablePath = process.env.FRIEND_STYLE_BROWSER;
const { WorkspaceSidebar } = await import('../src/pi/renderer/WorkspaceSidebar');
const { useAssistantWork } = await import('../src/pi/renderer/use-assistant-work');
const { Icon } = await import('../src/renderer/Icons');
styles.deregister();

const noop = () => {};
const act = async () => ({});
const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
after(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});
const settings: Settings = {
  profiles: [{ id: 'basic', model: 'default', baseUrl: '', locked: false, active: true }],
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
};
const view: View = {
  session: { id: 'outdoors', kind: 'chat', title: '徒步路线', workspace: '/example/周末计划',
    model: 'default', profileId: 'basic', created: 1, updated: 2, permission: 'ask', pinned: false, archived: false, status: 'idle' },
  messages: [
    { id: 'm1', role: 'user', at: 1, text: '整理一下徒步路线。', materials: [{ name: '路线.txt', text: '南门' }] },
    { id: 'm2', role: 'tool', at: 2, tool: 'write', text: '', file: '行程.md', applied: true, before: '', after: '沿溪步行到南门。' },
    { id: 'm3', role: 'assistant', agentName: '户外助手', at: 3, text: '从南门出发，可以沿溪步行。' },
  ],
  pending: [], delta: '', tools: [], queue: [],
};
const snapshot = { settings, sessions: [view.session], tasks: [] };
function composer(model: View, draft: string, attachments: string[] = []) {
  // useSuggestions reads visibility on its first render. No effects run on the server.
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  try {
    return renderToStaticMarkup(h(Composer, {
      view: model, settings, draft, attachments, act, workRoot: true, focusVersion: 0, onNewProject: noop,
      setDraft: noop, setAttachments: noop, onSettings: noop, onQuoteChange: noop, onSend: async () => {},
    }));
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

function filePanel() {
  const item = workTab(view.session.id, { tab: 'files', path: '行程.md', messageId: 'm2' });
  return renderToStaticMarkup(h('aside', { className: 'pi-right-panel' },
    h(WorkspaceTabs, { owner: view.session.id, deck: { tabs: [item], history: [item.id] },
      active: item.id, sessions: snapshot.sessions, views: { [view.session.id]: view },
      visit: noop, close: noop, move: noop, pin: noop }),
    h(Workbench, { view, selection: item.selection, memory: {}, tree: { visible: false, folders: new Set<string>() },
      prefs: desktopPrefs(settings), navigate: noop })));
}

test('Work styles load through the existing application stylesheet and respect user overrides', () => {
  assert.match(read('app.css'), /@import ['"]\.\/work-air\.css['"]/);
  const work = read('work-air.css');
  for (const pref of ['palette', 'accent', 'contrast']) assert.ok(work.includes('data-appearance-custom-' + pref));
  assert.doesNotMatch(work, /--wallpaper-|background-image:|!important|\.pi-assistant-page|\.pi-personal-/);
  assert.match(work, /prefers-reduced-motion: reduce/);
  assert.match(work, /pointer: coarse/);
  assert.match(read('workspace-sidebar.css'), /:root:not\(\[data-wallpaper='true'\]\)/);
});

test('Work keeps Stop available during follow-up, with one separate permission selector and a visible model picker', () => {
  const busy = { ...view, session: { ...view.session, status: 'running' as const } };
  for (const [draft, files, expected] of [['', [], 'stop'], ['继续', [], 'send'], ['', ['行程.md'], 'send']] as const) {
    const html = composer(busy, draft, [...files]);
    assert.deepEqual(html.match(/pi-(?:stop|send)-button/g),
      expected === 'send' ? ['pi-stop-button', 'pi-send-button'] : ['pi-stop-button']);
    assert.match(html, /aria-label="添加附件与工作模式"/);
    assert.equal(html.match(/pi-permission-button/g)?.length, 1);
    assert.ok(html.indexOf('添加附件与工作模式') < html.indexOf('pi-permission-button'));
    assert.ok(html.indexOf('pi-permission-button') < html.indexOf('pi-model-button'));
    assert.match(html, /aria-label="会话权限 · [^"]+"/);
    assert.match(html, /pi-model-button/);
  }
});

test('ordinary file panel keeps the selected tab, saved version and actual text preview', () => {
  const panel = filePanel();
  assert.match(panel, /aria-current="page"/);
  assert.match(panel, /aria-label="版本"/);
  assert.match(panel, /沿溪步行到南门/);
  assert.doesNotMatch(panel, /查看本轮变更|pi-line-diff/);
});

// Optional isolated Chromium pass for local layout checks. No Electron, service, external URL or build.
if (executablePath) {
  test('Work layout, color schemes, touch and reduced motion in the renderer', async (t) => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1312, height: 820 }, offline: true, colorScheme: 'light' });
    const modeSwitch = h(ProductModeSwitch, { mode: 'work', pendingDecisions: 2, onChange: noop });
    const sidebar = renderToStaticMarkup(h(function Sidebar() {
      return h(WorkspaceSidebar, {
        assistantWork: useAssistantWork(snapshot),
        snapshot, modeSwitch, act, seen: {}, mode: 'work', personalPage: 'chat', selectedId: view.session.id,
        select: noop, onPersonalPage: noop, unreadCompanionAlerts: 0, onNew: noop, onResources: noop, onStartAgent: noop,
        onSchedules: noop, onSchedule: noop, onSettings: noop, onCollapse: noop, onSearch: noop,
        onFork: noop, onCopy: noop, onSwitchProject: noop, onMarkRead: noop, onMarkUnread: noop,
      });
    }));
    const search = renderToStaticMarkup(h(GlobalSearch, {
      snapshot, mode: 'work', start: 'all', canBack: false, canForward: false, onPick: noop, onClose: noop,
    }));
    const title = renderToStaticMarkup(h('span', { className: 'pi-title-project' },
      h(Icon, { name: 'folder', size: 19 }), h('span', { className: 'pi-title' }, view.session.title),
      h(ModePicker, { modes: [...builtinModes], current: 'ptc', disabled: false, onSwitch: async () => {} }),
      h(SessionRolePicker, { settings, session: view.session, view, act })));
    const tabs = renderToStaticMarkup(h(ChatTabs, { trace: false, onChange: noop }));
    const tabsInChat = read('main.tsx').includes('!side && !mainPersonal && <ChatTabs');
    const messages = renderToStaticMarkup(h(Conversation, { act, view, onQuote: noop, onOpenFile: noop, onOpenUrl: noop }));
    const icon = 'data:image/svg+xml;base64,' + Buffer.from(read('../../../build/icon.svg')).toString('base64');
    for (const match of read('main.tsx').matchAll(/import '([^']+\.css)'/g)) css.add(new URL(match[1], renderer).href);
    const bundle = [...css, 'appearance.css', 'wallpaper.css'].map(read).join('\n')
      .replace("@import './work-air.css';", read('work-air.css'));
    const capture = async (name: string) => {
      if (process.env.FRIEND_STYLE_OUTPUT) await page.screenshot({
        path: join(process.env.FRIEND_STYLE_OUTPUT, name + '.png'), animations: 'disabled',
      });
    };
    const color = (selector: string, property = 'background-color') =>
      page.locator(selector).first().evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property);
    const tool = (name: 'sidebar' | 'search') =>
      renderToStaticMarkup(h('button', { className: 'pi-icon-button' }, h(Icon, { name, size: 16 })));
    const layout = async (state: 'home' | 'chat' | 'file', collapsed = false) => {
      const home = state === 'home';
      const dock = state === 'file';
      const nav = collapsed ? tool('sidebar') + tool('search') : '';
      const body = home ? '<div class="pi-start-welcome">' + renderToStaticMarkup(h(FriendMark)) +
        '<h1>今天想完成什么？</h1></div>' : messages;
      await page.setContent(`<!doctype html><html lang="zh" data-appearance-size="14" data-appearance-accent="neutral">
        <style>${bundle}</style><body><div id="root">${search}
        <div class="pi-app${collapsed ? ' pi-sidebar-hidden' : ''}" data-workspace-mode="work">${collapsed ? '' : sidebar}
        <main class="pi-content${dock ? ' has-desk' : ''}" style="--pane-width:38%">
          <header class="pi-titlebar">${nav}${title}<div class="pi-spacer"></div><div class="pi-toolbar">${tabsInChat ? '' : tabs}
            <button class="pi-icon-button"><span class="pi-terminal-icon">›_</span></button>
            <div class="pi-session-actions"><button class="pi-icon-button pi-session-actions-button">···</button></div>
            <button class="pi-icon-button pi-workbench-toggle" aria-pressed="${dock}">${renderToStaticMarkup(h(Icon, {name:'workbench'}))}</button>
          </div></header>
          <div class="pi-main-layout"><div class="pi-chat-area pi-ordinary-chat${home ? ' pi-start-chat' : ''}">
            ${tabsInChat ? tabs : ''}${body}${composer(view, home ? '' : '下午的行程也保留。')}
            ${home ? '<div class="pi-examples"><button>查资料</button><button>整理材料</button><button>并行分析</button></div>' : ''}
          </div>${dock ? filePanel() : ''}</div>
        </main></div></div></body></html>`.replaceAll('./friend.svg', icon));
    };
    const assertFits = async () => {
      const clipped = await page.locator('.pi-sidebar-main,.pi-titlebar,.pi-composer-bar,.pi-product-mode-option,.pi-chat-area')
        .evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className));
      assert.deepEqual(clipped, []);
      const action = await page.locator('.pi-send-button').boundingBox();
      assert.ok(action && action.x >= 0 && action.y + action.height <= page.viewportSize()!.height);
    };
    await layout('home');
    await assertFits();
    await capture('home');
    assert.equal(await color('.pi-app'), 'rgb(255, 255, 255)');
    assert.equal(await color('.pi-sidebar'), 'rgb(248, 250, 253)');
    assert.equal(await color('.pi-send-button'), 'rgb(46, 107, 234)');
    await layout('chat');
    await capture('chat');
    await layout('file');
    await capture('file');
    await assertFits();
    await page.locator('.pi-composer textarea').focus();
    const reference = await page.locator('.pi-composer').boundingBox();
    assert.equal((await page.locator('.pi-right-panel').boundingBox())?.y, 0);
    assert.equal(await color('.pi-message-user .pi-message-body', 'color'), 'rgb(255, 255, 255)');
    assert.equal(await color('.pi-sent-chip', 'color'), 'rgb(28, 41, 62)');
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await capture('night');
    assert.equal(await color('.pi-app'), 'rgb(16, 25, 37)');
    assert.equal(await color('.pi-right-panel', 'animation-name'), 'none');
    assert.equal(await color('.pi-composer', 'border-top-color'), 'rgb(156, 196, 255)');
    assert.equal(await color('.pi-message-user .pi-message-body'), 'rgb(39, 91, 178)');
    assert.deepEqual(await page.locator('.pi-composer').boundingBox(), reference);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    assert.equal(await color('.pi-app'), 'rgb(255, 255, 255)');
    assert.equal(await page.locator('.pi-composer textarea').first().inputValue(), '下午的行程也保留。');
    await page.setViewportSize({ width: 930, height: 552 });
    await capture('drawer');
    const header = await page.locator('.pi-titlebar').boundingBox();
    assert.equal(header?.height, 61);
    assert.equal((await page.locator('.pi-right-panel').boundingBox())?.y, header!.y + header!.height);
    await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset.wallpaper = 'true';
      root.style.setProperty('--wallpaper-image', 'linear-gradient(red, blue)');
      root.style.setProperty('--wallpaper-position', '22% 76%');
      root.dataset.appearanceCustomPalette = 'true';
      root.style.setProperty('--pi-paper', '#121322');
      root.style.setProperty('--pi-ink', '#eeeedd');
      root.dataset.appearanceCustomAccent = 'true';
      root.style.setProperty('--pi-brand', '#ffc044');
    });
    assert.equal(await color('.pi-app'), 'rgb(18, 19, 34)');
    assert.equal(await color('.pi-app', 'background-position'), '22% 76%');
    assert.match(await color('.pi-app', 'background-image'), /rgb\(255, 0, 0\)/);
    assert.equal(await color('.pi-send-button'), 'rgb(255, 192, 68)');
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
    await layout('chat');
    await page.evaluate(() => document.querySelector<HTMLDialogElement>('dialog.pi-global-search')?.showModal());
    await capture('search');
    assert.equal(await color('.pi-global-search .pg-item[aria-selected=true]'), 'rgb(237, 244, 255)');
    await page.evaluate(() => {
      document.querySelector<HTMLDialogElement>('dialog.pi-global-search')?.close();
      document.querySelector('.pi-app')?.setAttribute('data-workspace-mode', 'personal');
    });
    for (const selector of ['.pi-app', '.pi-global-search']) assert.equal(await color(selector, '--work-action'), '');
    await page.setViewportSize({ width: 640, height: 520 });
    await layout('home');
    await capture('small');
    await assertFits();
    await layout('chat', true);
    await capture('collapsed');
    await assertFits();
    for (const selector of ['.pi-title', '.mp-trigger-name', '.pi-role-picker select']) {
      const size = await page.locator(selector).first().boundingBox();
      assert.ok(size && size.width >= 48, selector + ' is too narrow to identify the selected value');
    }
    await layout('chat');
    await assertFits();
    await page.locator('.pi-content').evaluate(node => {
      node.setAttribute('data-work-studio', 'true');
      node.querySelector('.pi-title-project')!.innerHTML =
        '<span class="work-project-name">临时会话</span><span class="pi-title">一段长度超过窗口的会话标题</span>';
    });
    const projectBox = await page.locator('.work-project-name').boundingBox();
    assert.ok(projectBox && projectBox.width >= 56, 'project name must remain readable at minimum width');
    await assertFits();
    const touch = await browser.newPage({ hasTouch: true, offline: true, viewport: { width: 860, height: 620 } });
    await touch.setContent(await page.content());
    await touch.locator('.pi-app').evaluate(node => node.setAttribute('data-workspace-mode', 'work'));
    const trigger = touch.locator('.pi-session-row.is-active .pi-session-quick-actions button').first();
    assert.equal(await trigger.evaluate(node => getComputedStyle(node).opacity), '1');
    assert.ok((await trigger.boundingBox())!.height >= 36);
    assert.ok((await touch.locator('.pi-send-button').boundingBox())!.height >= 36);
    if (process.env.FRIEND_STYLE_OUTPUT) await touch.screenshot({
      path: join(process.env.FRIEND_STYLE_OUTPUT, 'touch.png'), animations: 'disabled',
    });
  });
}
