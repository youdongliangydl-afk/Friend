import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionPrefs, CompanionView, Preparation } from '../src/pi/companion-contract';
import type { Message, Snapshot, View } from '../src/pi/shared';
import {
  companionChatEntries, companionReference, localDateValue, mergeCompanionEntries, parseCompanionReference,
  personalChatSearch, resolveCompanionReference,
} from '../src/pi/renderer/useCompanion';
import { CompanionTimelineCard } from '../src/pi/renderer/CompanionShell';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { WorkspaceSidebar } = await import('../src/pi/renderer/WorkspaceSidebar');
const { MatterRail } = await import('../src/pi/renderer/MatterRail');
const { Conversation } = await import('../src/pi/renderer/Conversation');
styles.deregister();

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
after(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

const noop = () => {};
const never = () => assert.fail('Rendering must not send, adopt, or quote');
const noGrant = { enabled: false, scope: '', updatedAt: 0 };
const prefs: CompanionPrefs = {
  welcome: 'skipped', name: '', role: '', focus: [], exclude: [], proactive: false, modelId: '',
  important: false, urgent: false, sensing: false, suspended: false, autoContext: false, apps: [],
  grants: { lark: noGrant, files: noGrant, browser: noGrant, calendar: noGrant, mail: noGrant, work: noGrant },
  modelGrants: {}, shortcut: '', login: false,
};
const adopted: Preparation = {
  id: 'recommendation', sessionId: 'private-work', title: '展览路线', reason: '入口调整',
  body: '<script>alert(1)</script> 北门有电梯', source: '日历', state: 'adopted', created: 10,
  published: 30, expires: 45, priority: 'normal', adoptedAt: 42, version: 2,
};
const view = (patch: Partial<CompanionView> = {}): CompanionView => ({
  owner: 'personal', revision: 1, prefs, profiles: [], used: 0, preparations: [], goals: [], alerts: [], busy: false, ...patch,
});

test('the sidebar exposes four Personal destinations and keeps files and reports in the workbench', () => {
  const snapshot: Snapshot = {
    tasks: [], sessions: [], settings: {
      profiles: [], defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
    },
  };
  const sidebar = renderToStaticMarkup(h(WorkspaceSidebar, {
    snapshot, mode: 'personal', personalPage: 'prepared', unreadCompanionAlerts: 2, hasNewPreparations: true, confirmationCount: 1, act: async () => never(),
    seen: {}, select: never, onNew: never, onPersonalPage: never, onResources: noop, onStartAgent: noop,
    onSchedules: noop, onSchedule: noop, onSettings: noop, onCollapse: noop, onSearch: noop,
    onFork: noop, onCopy: noop, onSwitchProject: noop, onMarkRead: noop, onMarkUnread: noop,
  }));
  assert.deepEqual([...sidebar.matchAll(/class="pi-nav-button pi-personal-entry" aria-label="([^"]+)"/g)]
    .map(match => match[1]), ['主对话', '为你准备', '我的事项', '关于你']);
  assert.match(sidebar, /aria-label="为你准备" aria-current="true"/);
  assert.match(sidebar, /aria-description="2 条未读提醒"/);
  assert.match(sidebar, /aria-description="有新成果".*class="gallery-dot"/s);
  assert.match(sidebar, /aria-description="1 待确认".*class="gallery-confirm-count".*>1 待确认</s);
  assert.doesNotMatch(sidebar, /交付文件|历史汇报/);
  const rail = renderToStaticMarkup(h(MatterRail, {
    tab: 'matters', setTab: noop, reportTimes: new Map(), groups: [], onQuote: never, onOpenReport: never,
    decisions: [], expanded: false, onClose: noop, onExpand: noop, companion: {
      view: view({ preparations: [adopted] }), run: async () => never(), onChat: never,
    },
  }));
  assert.doesNotMatch(rail, /事项资料|交付文件|历史汇报/);
  assert.match(rail, /pa-rail__header.*搜索事项.*收起事项侧栏/s);
  assert.match(rail, /展览路线/);
  assert.doesNotMatch(rail, /还没有事项|private-work/);
});

test('adoption and alerts project one durable entry apiece in the original conversation', () => {
  const alerts: CompanionView['alerts'] = [
    { category: 'adoption', id: 'a', title: '已采用', text: '已保留原成果', at: 42, priority: 'normal', target: adopted.id },
    { id: 'b', title: '会前提醒', text: '请看会议冲突', at: 24, priority: 'urgent' },
    { id: 'c', title: '进展提醒', text: '请看原汇报', at: 45, priority: 'important', read: true },
  ];
  const stored = view({ preparations: [adopted, { ...adopted, state: 'ready', id: 'ready' }], alerts });
  const entries = companionChatEntries(stored);
  assert.deepEqual(entries.map(entry => [entry.id, entry.at]), [
    ['companion-alert-b', 24], ['companion-adoption-recommendation', 42], ['companion-alert-c', 45],
  ]);
  assert.deepEqual(companionChatEntries(JSON.parse(JSON.stringify(stored))), entries);
  const originals: Message[] = [
    { id: 'first', role: 'user', at: 20, text: '请整理路线' },
    { id: 'second', role: 'assistant', at: 28, text: '之前的回复' },
  ];
  const timeline = mergeCompanionEntries(originals, entries);
  assert.deepEqual(timeline.map(message => message.id), [
    'first', 'companion-alert-b', 'second', 'companion-adoption-recommendation', 'companion-alert-c',
  ]);
  assert.equal(timeline[0], originals[0]);
  assert.equal(originals.length, 2);
  const render = (index: number) => renderToStaticMarkup(h(CompanionTimelineCard, {
    entry: entries[index], run: async () => never(), onView: never,
  }));
  assert.match(render(0), /data-message-id="companion-alert-b".*紧急提醒 · 未读.*标为已读/s);
  assert.match(render(1), /已加入我的事项.*查看事项.*adoption-document.*展览路线/s);
  assert.match(render(1), /&lt;script&gt;/);
  assert.doesNotMatch(render(1), /<script|private-work|<textarea/);
  assert.match(render(2), /进展提醒/);
  assert.doesNotMatch(render(2), /未读|标为已读/);
});

test('a reopened draft resolves only an adopted item and carries a validated versioned pointer', () => {
  const stored = view({ preparations: [adopted, { ...adopted, id: 'available', state: 'ready' }] });
  const ref = companionReference(adopted);
  assert.deepEqual(ref, { kind: 'preparation', id: 'recommendation', version: 2 });
  assert.deepEqual(parseCompanionReference(JSON.parse(JSON.stringify({ ...ref, title: '无关标题' }))), ref);
  assert.equal(resolveCompanionReference(stored, ref), adopted);
  assert.equal(resolveCompanionReference(stored, { ...ref, id: 'available' }), undefined);
  assert.equal(resolveCompanionReference(view(), ref), undefined);
  for (const value of [null, 'text', { ...ref, id: '' }, { ...ref, version: 0 }, { ...ref, version: Infinity }]) {
    assert.equal(parseCompanionReference(value), undefined);
  }
});

test('the Personal transcript shows the stored discussion reference and a separate read-only receipt anchor', () => {
  const records = view({ preparations: [adopted] });
  const entries = companionChatEntries(records);
  const original: View = {
    session: {
      id: 'personal', kind: 'assistant', title: '个人助理', workspace: '/example', model: 'model',
      profileId: 'test', created: 1, updated: 50, permission: 'ask', pinned: false, archived: false, status: 'idle',
    },
    messages: [{ id: 'sent', role: 'user', at: 50, text: '第二天去是否也能走北门？', companionRef: companionReference(adopted) }],
    pending: [], delta: '', tools: [], queue: [],
  };
  const markup = renderToStaticMarkup(h(Conversation, {
    view: original,
    personalMainChat: true,
    act: async () => never(), onQuote: never, onOpenFile: never, onOpenUrl: never,
    renderCompanionReference: ref => h('span', { 'data-linked-version': ref.version }, resolveCompanionReference(records, ref)?.title),
    companionTimeline: {
      messages: mergeCompanionEntries(original.messages, entries),
      render: id => entries[0].id === id ? h(CompanionTimelineCard, { entry: entries[0], run: async () => never(), onView: never }) : undefined,
    },
  }));
  const anchor = markup.indexOf('data-message-id="companion-adoption-recommendation"');
  const sent = markup.indexOf('data-message-id="sent"');
  assert.ok(anchor >= 0 && sent > anchor);
  assert.match(markup.slice(sent), /data-linked-version="2">展览路线<\/span>.*第二天去是否也能走北门/s);
  assert.doesNotMatch(markup.slice(anchor, sent), /复制|引用到输入框|点赞|点踩/);
});

test('chat search intersects local dates, keyword terms, matters and delivery scope', () => {
  const endOfDay = new Date(2027, 0, 7, 23, 50).valueOf();
  const nextMorning = new Date(2027, 0, 8, 0, 10).valueOf();
  const records = [
    { id: 'late', at: nextMorning, text: 'PDF 开放，事项已结束', matter: { id: 'work', label: '周五评审' }, report: true },
    { id: 'report', at: endOfDay, text: 'PDF 周五开放', matter: { id: 'work', label: '周五评审' }, report: true },
    { id: 'question', at: endOfDay, text: 'PDF 什么时候开放？', matter: { id: 'work', label: '周五评审' } },
    { id: 'personal', at: endOfDay, text: 'PDF 包含展览开放时间', matter: { id: 'life', label: '看展计划' }, report: true },
  ];
  assert.equal(localDateValue(endOfDay), '2027-01-07');
  assert.equal(localDateValue(nextMorning), '2027-01-08');
  const ids = (query: string, date: string, matter: string, reportsOnly: boolean) =>
    personalChatSearch(records, query, date, matter, reportsOnly).map(record => record.id);
  assert.deepEqual(ids('pdf 开放', '2027-01-07', 'work', true), ['report']);
  assert.deepEqual(ids('', '2027-01-08', '', false), ['late']);
  assert.deepEqual(ids('周五评审', '', '', false), ['late', 'report', 'question']);
  assert.deepEqual(ids('开放', '', 'life', true), ['personal']);
});
