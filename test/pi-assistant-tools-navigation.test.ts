import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Session, Settings, Snapshot } from '../src/pi/shared';
import type { MacState } from '../src/pi/doro-mac-types';
import { scopeProductSnapshot } from '../src/pi/renderer/product-workspace-mode';
import { assistantToolOwner, type ToolOwner } from '../src/pi/renderer/assistant-tool-owner';
import { macSection, macChoiceLabels } from '../src/pi/renderer/mac-settings-search';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { SettingsPanel, searchableFields } = await import('../src/pi/renderer/SettingsPanel');
const { MacComputerHeading, MacOption } = await import('../src/pi/renderer/DoroMacSettings');
const { AssistantToolsStart, MacSearchEntry } = await import('../src/pi/renderer/MacSettingsEntry');
const { shortcutPanel } = await import('../src/pi/renderer/ShortcutSettings');
styles.deregister();

const settings: Settings = {
  permission: 'ask', defaultMode: 'steer', profiles: [], webProvider: 'duckduckgo', webConfigured: false,
};
const owner: Session = {
  id: 'assistant', kind: 'assistant', created: 0, updated: 0, archived: false, status: 'idle',
  permission: 'ask', model: 'local', pinned: false, title: 'personal-only', workspace: 'unlisted-directory',
  assistantPluginPolicy: { skills: { sample: true }, servers: {} },
};
const state: MacState = {
  policy: { control: 'off', visual: false, mail: 'off' }, screenCapture: false, paused: false, accessibility: false,
};
const noAction = () => assert.fail('viewing settings must not execute an action');
const renderSettings = (toolOwner?: ToolOwner, anchor?: string, section: '助理工具' | '输入与快捷键' = '助理工具',
  config = settings, sessions: Session[] = []) => render(h(SettingsPanel, {
  settings: config, sessions, target: { section, anchor }, toolOwner,
  onOpenPersonal: noAction, onOpenSession: noAction, onStartAgent: noAction, onSkillDraft: noAction,
  onClose: noAction, act: noAction,
}));

test('Work and Personal settings use the same minimal owner projection without disclosing the Personal session', () => {
  const work = { ...owner, kind: 'chat' as const, id: 'work', title: 'work' };
  const managed = { ...owner, kind: 'task' as const, id: 'managed', status: 'running' as const, managed: true };
  const source: Snapshot = { assistantId: owner.id, settings, sessions: [owner, work, managed], tasks: [] };
  const personal = scopeProductSnapshot(source, 'personal')!;
  const ordinary = scopeProductSnapshot(source, 'work')!;
  assert.ok(!ordinary.sessions.some((row) => row.kind === 'assistant'));
  const metadata = assistantToolOwner(personal, source.sessions);
  assert.deepEqual(metadata, { id: owner.id, assistantPluginPolicy: owner.assistantPluginPolicy, pluginsBusy: true });
  for (const scope of [ordinary, personal]) {
    const page = renderSettings(metadata, '当前窗口', '助理工具', settings, scope.sessions);
    assert.match(page, /aria-pressed="true">本机 Mac/);
    assert.doesNotMatch(page, /首次打开个人助理|personal-only|unlisted-directory/);
    const plugins = renderSettings(metadata, '插件', '助理工具',
      { ...settings, resources: { skills: ['sample'], servers: [] } }, scope.sessions);
    assert.match(plugins, /助理或托管任务正在运行/);
    assert.match(plugins, /aria-label="启用插件 sample" disabled=""/);
  }
});

test('Missing, archived, hidden and unrelated owners cannot open a Mac settings session', () => {
  assert.equal(assistantToolOwner(undefined, []), undefined);
  for (const patch of [{ archived: true }, { privateAssignmentHistory: true as const }, { parentId: 'other' },
    { id: 'unrelated' }, { isChild: true }]) {
    const candidate = { ...owner, ...patch };
    const metadata = assistantToolOwner({ assistantId: owner.id, sessions: [candidate] }, [candidate]);
    assert.equal(metadata, undefined);
    const page = renderSettings(metadata, '电脑操作');
    assert.match(page, /首次打开个人助理.*打开个人助理/);
    assert.doesNotMatch(page, /doro-mac-settings/);
  }
  const disabled = renderSettings(undefined, '电脑操作', '助理工具', { ...settings, desktop: { assistantEnabled: false } });
  assert.match(disabled, /前往实验室/);
  assert.doesNotMatch(disabled, /打开个人助理/);
});

test('The explicit first-use action opens Personal, whereas disabled collaboration only links to its preference', () => {
  const actions: string[] = [];
  for (const enabled of [true, false]) {
    const entry = AssistantToolsStart({ enabled, open: () => actions.push('personal'), configure: () => actions.push('settings') });
    entry.props.children[1].props.onClick();
  }
  assert.deepEqual(actions, ['personal', 'settings']);
});

test('Mac search uses row titles and resolves nested chat settings without toggling a policy', () => {
  const results = (term: string) => searchableFields.filter((field) => field.section === '助理工具' &&
    (field.label + ' ' + field.terms).toLowerCase().includes(term.toLowerCase())).map((field) => field.anchor);
  assert.deepEqual(results('当前窗口'), ['当前窗口', '当前窗口截图']);
  for (const [term, target] of [['本机 Mac', '电脑操作'], ['电脑操作', '电脑操作'], ['Freefall', 'Freefall 前台操作'],
    ['本次目标窗口', '当前窗口'], ['共享当前窗口截图', '当前窗口截图'], ['刷新权限', '系统权限'],
    ['听写', '语音模型'], ['飞书', '消息感知'], ['微信', '消息感知']]) {
    const [anchor] = results(term);
    assert.equal(macSection(anchor), target);
    assert.match(renderSettings({ id: owner.id }, anchor), /aria-pressed="true">本机 Mac/);
  }
  assert.equal(macSection('插件'), undefined);
  const options = render(h(MacSearchEntry, { label: '当前窗口截图', status: macChoiceLabels(state).当前窗口截图 }));
  assert.match(options, /<svg.*?当前窗口截图.*?已关闭/);
  assert.match(render(h(MacSearchEntry, { label: '电脑操作' })), /当前窗口与前台操作/);
});

test('Overview precedes advanced controls. Pause and resume are next to the title and remain distinct', () => {
  const common = { busy: false, toggle: noAction, open: noAction };
  const summary = render(h(MacComputerHeading, { ...common, state, overview: true }));
  assert.match(summary, /电脑操作.*?全部关闭.*?查看设置/);
  assert.doesNotMatch(summary, /授权|请求权限|暂停电脑操作/);
  const ready = render(h(MacComputerHeading, { ...common, state, overview: false }));
  assert.match(ready, /电脑操作.*?全部关闭.*?暂停电脑操作/);
  const screen = render(h(MacComputerHeading, { ...common, state, overview: false, perceptionOnly: true }));
  assert.match(screen, /电脑感知与操作.*全部关闭.*暂停电脑操作/);
  assert.doesNotMatch(screen, /两项权限独立设置|默认都关闭/);
  const paused = { ...state, paused: true };
  assert.match(render(h(MacComputerHeading, { ...common, state: paused, overview: false })), /电脑操作已暂停.*?窗口操作、前台操作和截图均关闭.*?解除暂停/);
  assert.match(render(h(MacComputerHeading, { ...common, overview: false,
    state: { ...paused, policy: { ...paused.policy, control: 'read' } } })), /恢复电脑操作/);
  for (const title of ['当前窗口', '当前窗口截图']) {
    const html = render(h(MacOption, { title, value: '关闭', children: '详情',
      navigation: { expanded: '当前窗口', select: noAction } }));
    assert.equal(html.includes('aria-expanded="true"'), title === '当前窗口');
    assert.equal(html.includes('hidden=""'), title !== '当前窗口');
  }
});

test('Key lookup starts with the filter and bindings. Preference and bulk actions resolve independently', () => {
  const page = (anchor?: string) => renderSettings(undefined, anchor, '输入与快捷键');
  const overview = page();
  const panel = overview.match(/<section class="pi-shortcut-settings" aria-label="输入与快捷键">(.*)<\/section><\/div><\/div><\/main>/)?.[1];
  assert.ok(panel, 'the shortcut settings region has an accessible name');
  assert.match(panel, /<span class="pi-shortcut-count" role="status" aria-live="polite">.*?<input type="search" class="pi-shortcut-search-input" aria-label="搜索快捷键"[^>]*>.*?<button type="button" id="shortcut-conversationSearch"[^>]*>.*?<span class="shortcut-overview-keys"><kbd data-index="0">⌘G<\/kbd>/);
  assert.match(panel, /id="shortcut-input-fields" hidden=""/);
  assert.equal(shortcutPanel('全局搜索'), 'list');
  assert.equal(shortcutPanel('清除所有快捷键'), 'more');
  assert.equal(shortcutPanel('重置所有快捷键'), 'more');
  for (const target of ['跟进消息行为', '换行快捷键', '发送快捷键', '临时切换跟进方式', '启用应用快捷键']) {
    assert.equal(shortcutPanel(target), 'input');
    assert.doesNotMatch(page(target), /id="shortcut-input-fields" hidden/);
  }
});
