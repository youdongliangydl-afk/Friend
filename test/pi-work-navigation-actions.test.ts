import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Session, Settings, Snapshot, TerminalTaskSummary } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { WorkspaceSidebar } = await import('../src/pi/renderer/WorkspaceSidebar');
styles.deregister();

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
after(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

const settings: Settings = {
  profiles: [], defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
  agents: [{ id: 'review', pinned: true, name: '校对助理', prompt: '检查错别字。' }],
};
const noop = () => {};
function sidebar(data: Partial<Snapshot> = {}, mode: 'work' | 'personal' = 'work') {
  const snapshot: Snapshot = { sessions: [], tasks: [], settings, ...data };
  return renderToStaticMarkup(h(WorkspaceSidebar, {
    snapshot, mode, personalPage: 'chat', act: async () => ({}), seen: {}, select: noop, onNew: noop,
    onPersonalPage: noop, unreadCompanionAlerts: 0, onResources: noop, onStartAgent: noop, onSchedules: noop,
    onSchedule: noop, onSettings: noop, onCollapse: noop, onSearch: noop, onFork: noop,
    onCopy: noop, onSwitchProject: noop, onMarkRead: noop, onMarkUnread: noop,
  }));
}
function actions(html: string) {
  const block = html.match(/<nav class="work-navigation-actions"[^>]*>(.*?)<\/nav>/s);
  assert.ok(block);
  return block[1];
}
const labels = (markup: string) => [...markup.matchAll(/<button [^>]*aria-label="([^"]+)"/g)].map(match => match[1]);

test('Work places new chat alone above the five tools, with search first in keyboard order', () => {
  const work = sidebar();
  const nav = actions(work);
  const [first, second] = nav.split('<div class="work-navigation-tools">');
  assert.deepEqual(labels(first), ['新建会话', '新建项目']);
  assert.deepEqual(labels(second), ['搜索会话', '插件与技能', '定时任务', '终端任务', '审核']);
  assert.equal(second.match(/<svg /g)?.length, 5);
  assert.match(second, /aria-label="审核" title="审核" aria-pressed="false"/);
  assert.equal(second.replace(/<[^>]+>/g, '').trim(), '');
  assert.match(second, /^<button [^>]*class="pi-nav-button work-find"/);
  assert.equal(nav.match(/<button type="button"/g)?.length, 7);
  assert.equal(nav.match(/<svg /g)?.length, 7);
  assert.equal(nav.replace(/<[^>]+>/g, '').trim(), '新建会话⌘N');
  assert.doesNotMatch(nav, /disabled|tabindex|<details|<summary/i);
  assert.doesNotMatch(work, /work-secondary|更多工具/);
  assert.ok(work.indexOf('和 校对助理 对话') > work.indexOf('</nav>'));
  assert.doesNotMatch(sidebar({}, 'personal'), /work-navigation-actions|pi-terminal-overview-trigger/);
});

test('审核 counts actionable session IDs once, even before filtering, and hides zero', () => {
  const session: Session = { id:'one', title:'计划', kind:'chat', workspace:'/甲', model:'test',
    created:1, updated:1, permission:'ask', pinned:false, archived:false, status:'waiting', workReview:true };
  const quota = {state:'confirm' as const, resetAt:1, queuedAt:1, token:'test'};
  const nav = actions(sidebar({sessions:[
    {...session, quota}, {...session, id:'two', status:'idle', workReview:undefined, quota},
    {...session, id:'archived', archived:true}, {...session, id:'managed', managed:true},
    {...session, id:'side', parentId:'one', sideChat:true}, {...session, id:'auto', workReview:undefined},
    {...session, id:'expired', status:'running'},
  ]}));
  assert.match(nav, /aria-pressed="false" aria-description="2 个会话待审核"/);
  assert.match(nav, /class="work-review-count" aria-hidden="true">2<\/span>/);
  assert.doesNotMatch(actions(sidebar()), /work-review-count|个会话待审核/);
});

test('Work hints follow the configured shortcuts, disabled shortcuts and enabled schedule count', () => {
  const nav = actions(sidebar({ settings: { ...settings,
    desktop: { shortcuts: { newTask: ['Mod+Alt+KeyN'], search: ['Mod+Alt+KeyK'] } },
  }, chatSchedules: [true, false].map((enabled, index) => ({
    sessionId: String(index), config: { prompt: '整理', rule: { kind: 'daily', time: '10:00' } },
    description: '每天', enabled, paused: !enabled, running: false, missedCount: 0, runs: [],
  })) }));
  assert.match(nav, /title="新建会话 · ⌘⌥N"/);
  assert.match(nav, /title="搜索项目与会话 · ⌘⌥K"/);
  assert.match(nav, /title="插件与技能"/);
  assert.match(nav, /title="定时任务 · 1 个已启用"/);
  const disabled = actions(sidebar({ settings: { ...settings, desktop: { shortcutsEnabled: false } } }));
  assert.match(disabled, /title="搜索项目与会话"/);
  assert.doesNotMatch(disabled, /⌘/);
});

test('the terminal trigger keeps the modal and distinguishes running from pending tasks', () => {
  const item = (state: TerminalTaskSummary['state'], id: number): TerminalTaskSummary => ({
    state, sessionId: 'A', messageId: String(id), command: 'echo ok', sessionTitle: '记录', startedAt: 1,
  });
  const idle = actions(sidebar());
  assert.match(idle, /aria-label="终端任务" aria-haspopup="dialog" aria-expanded="false"/);
  assert.doesNotMatch(idle, /pi-terminal-overview-count/);
  const mixed = actions(sidebar({ terminalTasks: [item('running', 0), item('approval', 1)] }));
  assert.match(mixed, /title="终端任务 · 1 个运行中 · 1 个等待批准"/);
  assert.match(mixed, /data-pending="1">2<\/span>/);
  const many = actions(sidebar({ terminalTasks: Array.from({ length: 120 }, (_, index) => item('running', index)) }));
  assert.match(many, /aria-label="120 个运行中">99\+<\/span>/);
  assert.doesNotMatch(many, /data-pending/);
});
