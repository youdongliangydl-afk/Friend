import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionPrefs, CompanionRun, CompanionView, Goal, Preparation } from '../src/pi/companion-contract';
import { CompanionChat, CompanionMatters, CompanionPrepared, companionMatterCount } from '../src/pi/renderer/CompanionPages';

const now = Date.now();
const day = 86_400_000;
const grant = { enabled: false, scope: '', updatedAt: 0 };
const prefs: CompanionPrefs = {
  welcome: 'skipped', name: '', role: '', focus: [], exclude: [], proactive: false, mode: 'balanced', modelId: '',
  important: false, urgent: false, sensing: false, suspended: false, autoContext: false, apps: [],
  grants: { lark: grant, files: grant, browser: grant, calendar: grant, mail: grant, work: grant },
  modelGrants: {}, shortcut: '', login: false,
};
const run: CompanionRun = async () => assert.fail('Rendering or browsing must not issue a command');
const onChat = () => assert.fail('Rendering or browsing must not change the chat reference');
const onDismiss = () => assert.fail('Rendering must not dismiss the reference');

function view(patch: Partial<CompanionView> = {}): CompanionView {
  return { owner: 'test-owner', revision: 1, prefs, profiles: [], used: 0, preparations: [], goals: [], alerts: [], busy: false, ...patch };
}

function preparation(patch: Partial<Preparation> = {}): Preparation {
  return {
    id: 'result', sessionId: 'private-session', title: '下次例会的提纲', source: '本地文件 · 已授权目录',
    reason: '会议将讨论三个议题', body: '这份成果只在预览中显示。', state: 'ready', created: now - day,
    published: now - 1000, expires: now + day, priority: 'normal', version: 1, ...patch,
  };
}

function goal(patch: Partial<Goal> = {}): Goal {
  return {
    id: 'goal', title: '整理研究材料', cadenceDays: 7, due: now + day, deadline: now + 2 * day, updated: now,
    state: 'active', stages: [{ id: 'stage', title: '收集文献', tasks: ['归档期刊'], done: false }],
    progress: '', next: '补齐期刊索引', results: [{ id: 'output', title: '阅读清单', body: '第一版文献清单。', at: now }],
    version: 3, ...patch,
  };
}

test('the preparation homepage shows the initial empty state and a real navigation action', () => {
  const html = renderToStaticMarkup(createElement(CompanionPrepared, { view: view(), run, onChat, onMatters: onChat }));
  assert.match(html, /暂时没有新推荐/);
  assert.match(html, /查看我的事项/);
  assert.doesNotMatch(html, /<form|<textarea|采用<\/button>|忽略<\/button>/);
});

test('the recommendation list only includes current standalone preparations and their metadata', () => {
  const html = renderToStaticMarkup(createElement(CompanionPrepared, { view: view({ preparations: [
    preparation(), preparation({ id: 'expired', title: '已过期资料', expires: now - 1 }),
    preparation({ id: 'adopted', title: '已采用材料', state: 'adopted' }),
    preparation({ id: 'child', title: '归入目标的资料', goalId: 'goal' }),
  ] }), run, onChat }));
  assert.match(html, /下次例会的提纲/);
  assert.match(html, /本地文件 · 已授权目录/);
  assert.match(html, /预览成果/);
  assert.match(html, /class="preparation-cover"/);
  assert.match(html, /aria-description="未读"/);
  assert.match(html, /class="gallery-expiring"/);
  assert.doesNotMatch(html, /忽略<\/button>|采用并回到主对话|准备依据/);
  assert.doesNotMatch(html, /已过期资料|已采用材料|归入目标的资料|这份成果只在预览中显示|private-session|<textarea/);
});

test('explicit preview preserves the gallery and shows only the selected edition with separate actions', () => {
  const row = preparation({ expires: now + day * 3 });
  const props = { run, onChat, focusedId: row.id };
  const html = renderToStaticMarkup(createElement(CompanionPrepared, { ...props,
    view: view({ preparations: [row, preparation({ id: 'other', title: '其他成果', body: '不应透露' })] }),
  }));
  assert.match(html, /gallery-grid.*其他成果.*gallery-reader.*准备依据.*会议将讨论三个议题.*这份成果只在预览中显示。/s);
  assert.match(html, /忽略<\/button>.*采用并回到主对话/s);
  assert.doesNotMatch(html, /不应透露|private-session/);
  const expired = renderToStaticMarkup(createElement(CompanionPrepared, { ...props,
    view: view({ preparations: [{ ...row, expires: now - 1 }] }),
  }));
  assert.match(expired, /成果已更新、到期或移除/);
  assert.doesNotMatch(expired, /采用并回到主对话|这份成果只在预览中显示。/);
});

test('a focused adopted matter reads its saved result with inert markup and links', () => {
  const item = preparation({
    state: 'adopted', expires: now - day, adoptedAt: now - 2 * day, version: 5,
    body: '## 原始成果\n\n<script>unsafe()</script>\n\n[链接](javascript:unsafe) ![图片](https://example.invalid/image.jpg)',
  });
  const html = renderToStaticMarkup(createElement(CompanionMatters, { view: view({ preparations: [item] }), run, onChat, focusedId: item.id }));
  assert.match(html, /<details[^>]+open/);
  assert.match(html, /已采用/);
  assert.match(html, /原始成果/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /回主对话继续/);
  assert.doesNotMatch(html, /<script|href=|<img|private-session|继续完善|<textarea/);
});

test('matters search counts only top-level goals, adopted results and restored archives', () => {
  const current = view({
    goals: [goal()], preparations: [preparation(), preparation({ id: 'saved', title: '评审结论', state: 'adopted' }),
      preparation({ id: 'goal-saved', title: '阶段成果', state: 'adopted', goalId: 'goal' })],
    restoredMatters: [{ id: 'goal', title: '旧项目调研', goal: '核对电子档案', created: now, updated: now, tasks: [], reports: [] }],
  });
  assert.equal(companionMatterCount(current), 3);
  assert.equal(companionMatterCount(current, '收集文献'), 1);
  assert.equal(companionMatterCount(current, '评审结论 已采用'), 1);
  assert.equal(companionMatterCount(current, '阶段成果'), 0);
  assert.equal(companionMatterCount(current, '电子档案'), 1);
  const archive = renderToStaticMarkup(createElement(CompanionMatters, { view: current, run, onChat, query: '电子档案' }));
  assert.match(archive, /迁移归档/);
  assert.match(archive, /旧项目调研/);
  assert.match(archive, /只读/);
  assert.doesNotMatch(archive, /回主对话继续|整理研究材料|评审结论/);
});

test('goal details distinguish verified assistant outputs from the user’s recorded progress', () => {
  const item = goal();
  const html = renderToStaticMarkup(createElement(CompanionMatters, { view: view({ goals: [item] }), run, onChat, focusedId: item.id }));
  assert.match(html, /阶段计划.*收集文献.*当前阶段/);
  assert.match(html, /本人进展.*还没有记录本人进展/);
  assert.match(html, /助理成果.*阅读清单.*第一版文献清单/);
  assert.doesNotMatch(html, /已实现|更新进展|取消目标|调整目标/);
});

test('the usage card reports real thresholds without removing adopted work', () => {
  const current = view({ used: 401_000, prefs: { ...prefs, dailyLimit: 400_000 }, preparations: [preparation({ state: 'adopted' })] });
  const html = renderToStaticMarkup(createElement(CompanionMatters, { view: current, run, onChat, onSettings: onChat }));
  assert.match(html, /已到上限/);
  assert.match(html, /401,000 \/ 400,000/);
  assert.match(html, /<progress[^>]+max="400000"[^>]+value="400000"/);
  assert.match(html, /明确交办的工作独立处理/);
  assert.match(html, /下次例会的提纲/);
  assert.match(html, /管理资源限制/);
});

test('the main-chat goal controls reflect current state and keep setup separate from approval', () => {
  const item = goal();
  const chat = (state: Goal['state']) => renderToStaticMarkup(createElement(CompanionChat, {
    item, view: view({ goals: [{ ...item, state }] }), run, onChat, onDismiss,
  }));
  assert.match(chat('active'), /更新进展.*调整目标.*暂停跟进.*取消目标/);
  assert.match(chat('paused'), /已暂停.*恢复跟进/);
  assert.doesNotMatch(chat('paused'), /暂停跟进<\/button>/);
  assert.doesNotMatch(chat('cancelled'), /确认取消目标|更新进展|取消目标<\/button>|恢复跟进/);
  assert.match(chat('completed'), /已实现/);
  const creation = renderToStaticMarkup(createElement(CompanionChat, { view: view(), run, onChat, onDismiss, createGoal: true }));
  assert.match(creation, /截止时间（可选）.*回顾间隔（天）.*查看方案/);
  assert.doesNotMatch(creation, /确认建立目标<\/button>/);
});

test('the chat reference only exposes a currently adopted result and offers explicit revision', () => {
  const item = preparation({ state: 'adopted' });
  const render = (preparations: Preparation[]) => renderToStaticMarkup(createElement(CompanionChat, {
    item, view: view({ preparations }), run, onChat, onDismiss,
  }));
  const available = render([item]);
  assert.match(available, /移除引用.*查看成果.*继续完善/);
  assert.doesNotMatch(available, /确认继续完善|<textarea/);
  for (const unavailable of [render([]), render([{ ...item, state: 'ready' }])]) {
    assert.match(unavailable, /引用的事项暂不可用/);
    assert.doesNotMatch(unavailable, /继续完善|下次例会的提纲/);
  }
});

test('the explicit outgoing entry is mounted only at the main chat surface', () => {
  const current = view({ outgoing: { available: ['mail'], larkChats: [], receipts: [] } });
  const props = { view: current, run, onChat };
  const chat = renderToStaticMarkup(createElement(CompanionChat, { ...props, onDismiss }));
  assert.match(chat, /建立长期目标.*拟消息/);
  assert.doesNotMatch(chat, /确认发送<\/button>/);
  for (const readonly of [CompanionMatters, CompanionPrepared]) {
    assert.doesNotMatch(renderToStaticMarkup(createElement(readonly, props)), /拟消息|确认发送/);
  }
});
