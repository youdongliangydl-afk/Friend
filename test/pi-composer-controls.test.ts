import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { View, Settings } from '../src/pi/shared';
import type { ComposerCommand } from '../src/pi/renderer/ComposerCommands';
import type { WorkCall } from '../src/pi/renderer/useWorkCall';
import { rebindComposer, defaultComposerKeys } from '../src/pi/composer-keys';

const css = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.css')) return next(url, context);
    return { format: 'module', source: '', shortCircuit: true };
  },
});
const { Composer } = await import('../src/pi/renderer/Composer');
const { ComposerCommands, ComposerOptions, commandMenuBounds, matchCommands, menuKeyIndex, commandId, slashCommandQuery, stagedCommand } = await import('../src/pi/renderer/ComposerCommands');
const { ComposerKeySettings } = await import('../src/pi/renderer/ComposerKeySettings');
const { DraftFileProblems, replaceDraftFile } = await import('../src/pi/renderer/DraftFiles');
const { DraftChip } = await import('../src/pi/renderer/Capture');
css.deregister();

const previous = ['document', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
after(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
const noop = () => {};
const settings: Settings = {
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
  profiles: [{ id: 'test', model: 'long model name for a constrained width', baseUrl: '', locked: false, active: true }],
};
const view: View = {
  session: { id: 'primary', kind: 'chat', title: '讨论', workspace: '/example/work',
    model: settings.profiles[0].model, profileId: 'test', created: 1, updated: 2,
    permission: 'ask', pinned: false, archived: false, status: 'idle' },
  messages: [], pending: [], delta: '', tools: [], queue: [],
};
function compose(patch: Partial<View['session']>, draft = '', attachments: string[] = [], prefs = settings) {
  const session = { ...view.session, ...patch };
  return renderToStaticMarkup(h(Composer, {
    view: { ...view, session }, settings: prefs, draft, attachments, compactWork: true, workRoot: true,
    workCall: { session, unconfirmed: [] } as unknown as WorkCall,
    focusVersion: 0, act: async () => ({}), setDraft: noop, setAttachments: noop,
    onNewProject: noop, onSettings: noop, onQuoteChange: noop, onSend: async () => {},
  }));
}

test('one ordinary toolbar keeps model, voice and primary action in the same order across states', () => {
  for (const status of ['idle', 'running'] as const) for (const draft of ['', '补充说明']) {
    const html = compose({ status }, draft);
    const one = (pattern: RegExp) => assert.equal(html.match(pattern)?.length, 1, String(pattern));
    assert.doesNotMatch(html, /aria-label="截图"|选择截图范围/);
    one(/wf-voice-start/g);
    one(/pi-model-button/g);
    assert.doesNotMatch(html, /aria-label="展开编辑"/);
    if (status === 'running') one(/pi-stop-button/g);
    if (status !== 'running' || draft) one(/pi-send-button/g);
    else assert.doesNotMatch(html, /pi-send-button/);
    const primary = status === 'running' && !draft ? 'pi-stop-button' : 'pi-send-button';
    assert.match(html, new RegExp(primary));
    one(/pi-permission-button/g);
    const positions = ['添加附件与工作模式', 'pi-permission-button', 'pi-model-button', 'wf-voice-start', primary]
      .map(label => html.indexOf(label));
    assert.ok(positions[0] > 0);
    assert.deepEqual([...positions].sort((a,b) => a-b), positions);
    assert.doesNotMatch(html, /普通模式|work-extra-tools|现在调整|work-steer-mode|更多输入选项/);
  }
  assert.match(compose({ status: 'running' }, '', ['notes.pdf']), /pi-send-button/);
});

test('Work displays the current session permission independently of the new-session default', () => {
  for (const [permission, label] of [
    ['allPermissions', '自动执行'],
    ['auto', '智能审批'],
    ['ask', '逐项审批'],
  ] as const) {
    const html = compose({ permission }, '', [], { ...settings, permission: 'allPermissions' });
    assert.match(html, new RegExp(`aria-label="会话权限 · ${label}".*?<span>${label}</span>`));
    assert.doesNotMatch(html, /完全授权/);
  }
});

test('only a special mode creates a removable badge before the editor', () => {
  for (const workMode of ['plan', 'goal'] as const) {
    const html = compose({ workMode });
    const index = html.indexOf('pi-active-mode');
    assert.ok(index >= 0 && index < html.indexOf('<textarea'));
    assert.match(html, workMode === 'plan' ? /退出规划模式/ : /退出目标模式/);
  }
  assert.doesNotMatch(compose({ workMode: 'normal' }), /pi-active-mode/);
});

test('the add menu keeps common commands and pairs goal with plan, while slash exposes the full dictionary', () => {
  const commands = [
    'file', 'project', 'plan', 'goal', 'normal', 'agents', 'mcp', 'side', 'new', 'compact',
    'reload-instructions', 'export', 'handoff', 'fork', 'delegate', 'new-project', 'delegate-options',
  ].map((key, index): ComposerCommand => ({
    key, group: index < 2 ? '添加文件' : '命令', label: key, icon: 'file', execute: noop,
    slashOnly: key === 'delegate-options' || key === 'new-project',
  }));
  const html = renderToStaticMarkup(h(ComposerCommands, { commands, onSelect: noop }));
  assert.match(html, /pi-command-files.*pi-command-ways.*工作方式.*命令与技能/);
  assert.doesNotMatch(html, /normal|agents|mcp|<details|<summary|更多命令|当前项目|重开后只读汇总|delegate-options|new-project/);
  assert.deepEqual([...html.matchAll(/<small aria-hidden="true">\/([^<]+)/g)].map(match => match[1]), [
    'file', 'project', 'goal', 'plan', 'compact', 'side',
  ]);
  assert.deepEqual(matchCommands(commands, '').map(c => c.key), commands.map(c => c.key).sort());
  for (const query of ['plan', 'delegate-options', 'new-project']) {
    const results = matchCommands(commands, query);
    assert.equal(results.length, 1);
    const slash = renderToStaticMarkup(h(ComposerCommands, { commands: results, slash: true, onSelect: noop }));
    assert.match(slash, /role="option"/);
    assert.ok(slash.includes('/' + query));
  }
});

test('long menu navigation wraps, skips unrelated keys and supports jumping to either end', () => {
  assert.equal(menuKeyIndex('ArrowDown', 0, 36), 1);
  assert.equal(menuKeyIndex('ArrowUp', 0, 36), 35);
  assert.equal(menuKeyIndex('ArrowDown', 35, 36), 0);
  assert.equal(menuKeyIndex('End', 2, 36), 35);
  assert.equal(menuKeyIndex('Home', 35, 36), 0);
  assert.equal(menuKeyIndex('ArrowDown', -1, 0), undefined);
  for (const key of ['Enter', 'Escape', 'Tab', 'a']) assert.equal(menuKeyIndex(key, 2, 6), undefined);
  const html = renderToStaticMarkup(h(ComposerOptions, {
    label: '本轮委派选项', children: h('button', { type: 'button' }, '返回草稿'),
  }));
  assert.match(html, /role="group" aria-label="本轮委派选项"/);
  assert.doesNotMatch(html, /aria-pressed="true"/);
});

test('a long command menu stays within the visible chat, including a narrow right-side conversation', () => {
  const wide = commandMenuBounds({ left: 250, top: 785, bottom: 816 },
    { left: 200, right: 1320, top: 104, bottom: 860 }, 1320, 860);
  assert.deepEqual(wide, { left: 0, width: 356, height: 520, side: 'above' });
  const narrow = commandMenuBounds({ left: 936, top: 234, bottom: 265 },
    { left: 910, right: 1200, top: 65, bottom: 790 }, 1170, 700);
  assert.equal(narrow.side, 'below');
  assert.equal(narrow.width, 240);
  assert.equal(narrow.height, 415);
  assert.equal(936 + narrow.left + narrow.width, 1160);
  const short = commandMenuBounds({ left: 14, top: 140, bottom: 172 }, undefined, 304, 240);
  assert.equal(short.height, 118);
  assert.equal(short.width, 284);
});

test('settings present editable send, reverse and newline commands with a choice of default mode', () => {
  const html = renderToStaticMarkup(h(ComposerKeySettings, {
    settings: { ...settings, desktop: { composerKeys: rebindComposer(defaultComposerKeys, 'send', 'altEnter') } },
    disabled: false, save: noop, choose: noop,
  }));
  assert.equal(html.match(/<select/g)?.length, 3);
  assert.match(html, /引导命令/);
  assert.match(html, /排队命令/);
  assert.match(html, /aria-label="发送快捷键".*?<option value="altEnter" selected="">⌥ Enter<\/option>/s);
  assert.match(html, /恢复默认/);
});

test('legacy pictures can be removed but never retaken', () => {
  const props = { id: 's', path: '截图-2026-01-05-bcdfe001.png', onRemove: noop };
  assert.doesNotMatch(renderToStaticMarkup(h(DraftChip, props)), /重新截取/);
  const legacy = renderToStaticMarkup(h(DraftChip, { ...props, source: 'app' }));
  assert.match(legacy, /窗口截图.*移除/);
  assert.doesNotMatch(legacy, /重新截取/);
});

test('restoring a connection keeps the draft visible without a manual step or an error', () => {
  const locked = { ...settings.profiles[0], locked: true };
  const html = compose({}, '', [], { ...settings, profiles: [locked] });
  assert.doesNotMatch(html, /pi-key-status|前往解锁|模型未解锁/);
  const pending = compose({}, '保留草稿', [], { ...settings, profiles: [{ ...locked, unlocking: true }] });
  assert.match(pending, /正在恢复模型连接/);
  assert.equal(pending.match(/正在恢复模型连接/g)?.length, 1);
  assert.match(pending, /保留草稿/);
  assert.match(pending, /class="pi-send-button"[^>]*disabled/);
  assert.doesNotMatch(pending, /解锁|连接不可用|连接失败/);
});

test('slash completion mixes skills, orders recently used identities and stages without executing', () => {
  let calls = 0;
  const rows: ComposerCommand[] = [
    { key: 'plan', group: '命令', label: '规划', icon: 'plan', execute: () => calls++ },
    { key: 'side', group: '命令', label: '侧边对话', icon: 'sidebar', execute: () => calls++ },
    { key: 'plan', group: '技能', label: 'plan', icon: 'skills', execute: () => calls++ },
  ];
  const [plan, side, skill] = rows;
  assert.deepEqual(matchCommands(rows, ''), [plan, skill, side]);
  assert.deepEqual(matchCommands(rows, 'plan'), [plan, skill]);
  assert.deepEqual(matchCommands(rows, '侧边'), [side]);
  assert.deepEqual(stagedCommand('/plan 做一页提纲', commandId(plan), rows), {command: plan, rest: '做一页提纲'});
  assert.equal(stagedCommand('/plan ', commandId(skill), rows), undefined);
  assert.equal(stagedCommand('/plan ', undefined, rows), undefined);
  assert.equal(stagedCommand('/side ', commandId(plan), rows), undefined);
  assert.equal(calls, 0);
});

test('one failed attachment blocks send and can be replaced without losing other selections', () => {
  const original = ['one.md', 'invalid.pdf', 'three.png'];
  assert.deepEqual(replaceDraftFile('/project', original, 'invalid.pdf', '/new/choice.md'),
    ['one.md', '/new/choice.md', 'three.png']);
  assert.deepEqual(replaceDraftFile('/project', original, 'invalid.pdf'), ['one.md', 'three.png']);
  assert.equal(replaceDraftFile('/project', original, 'removed.txt', 'new.txt'), original);
  const problems = renderToStaticMarkup(h(DraftFileProblems, {
    failed: ['moved.txt', 'gone.pdf'], ready: 1, disabled: false, retry: noop, remove: noop,
  }));
  assert.match(problems, /1 \/ 3 份就绪.*重选 moved.txt.*移除 moved.txt.*重选 gone.pdf.*移除 gone.pdf/);
  const html = renderToStaticMarkup(h(Composer, {
    view, settings, draft: '有待选资料', attachments: ['ready.txt'], restoredAttachments: ['gone.txt'],
    focusVersion: 0, act: async () => ({}), setDraft: noop, setAttachments: noop,
    onSettings: noop, onQuoteChange: noop, onSend: async () => {},
  }));
  assert.match(html, /重选 gone.txt.*移除 gone.txt.*移除 ready.txt.*pi-send-button[^>]*disabled/);
});

test('expand only appears for long or multiline drafts, and usage stays out of the footer', () => {
  assert.match(compose({}, '第一段\n第二段\n第三段'), /aria-label="展开编辑"/);
  assert.match(compose({}, '正文'.repeat(100)), /aria-label="展开编辑"/);
  assert.doesNotMatch(compose({}, '短消息'), /aria-label="展开编辑"/);
  const html = renderToStaticMarkup(h(Composer, {
    view: { ...view, metrics: { rounds: 1, steps: 2, total: 1500 } }, settings, draft: '', attachments: [],
    focusVersion: 0, act: async () => ({}), setDraft: noop, setAttachments: noop,
    onSettings: noop, onQuoteChange: noop, onSend: async () => {},
  }));
  assert.doesNotMatch(html, /运行统计|Token 用量/);
});

test('an inline slash affects only the active token, never a URL or project path', () => {
  assert.deepEqual(slashCommandQuery('草稿 /P 后文', 5), { start: 3, query: 'p' });
  assert.deepEqual(slashCommandQuery('请/规划'), { start: 1, query: '规划' });
  assert.equal(slashCommandQuery('https://example.com/plan'), undefined);
  assert.equal(slashCommandQuery('src/plan'), undefined);
  const plan: ComposerCommand = { key: 'plan', label: '规划', group: '命令', icon: 'plan', execute: noop };
  assert.deepEqual(stagedCommand('草稿 /plan 后文', commandId(plan), [plan], 3), { command: plan, rest: '草稿 后文' });
});
