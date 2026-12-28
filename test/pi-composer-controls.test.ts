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
const { ComposerCommands, ComposerOptions, commandMenuBounds, matchCommands, menuKeyIndex } = await import('../src/pi/renderer/ComposerCommands');
const { ComposerKeySettings } = await import('../src/pi/renderer/ComposerKeySettings');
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

test('one ordinary toolbar keeps model, capture, voice and primary action in the same order across states', () => {
  for (const status of ['idle', 'running'] as const) for (const draft of ['', '补充说明']) {
    const html = compose({ status }, draft);
    const one = (pattern: RegExp) => assert.equal(html.match(pattern)?.length, 1, String(pattern));
    one(/aria-label="截图"/g);
    one(/aria-label="选择截图范围"/g);
    one(/wf-voice-start/g);
    one(/pi-model-button/g);
    one(/pi-(?:stop|send)-button/g);
    const primary = status === 'running' && !draft ? 'pi-stop-button' : 'pi-send-button';
    assert.match(html, new RegExp(primary));
    const positions = ['pi-permission-button', 'pi-model-button', 'aria-label="截图"', 'wf-voice-start', primary]
      .map(label => html.indexOf(label));
    assert.ok(positions[0] > 0);
    assert.deepEqual([...positions].sort((a,b) => a-b), positions);
    assert.doesNotMatch(html, /普通模式|work-extra-tools|现在调整|work-steer-mode|更多输入选项/);
  }
  assert.match(compose({ status: 'running' }, '', ['notes.pdf']), /pi-send-button/);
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

test('the add menu pairs files and modes, then lists every available command without folded or unrelated rows', () => {
  const commands = [
    'file', 'project', 'plan', 'goal', 'normal', 'agents', 'mcp', 'side', 'new', 'compact',
    'reload-instructions', 'export', 'handoff', 'fork', 'delegate', 'new-project', 'delegate-options',
  ].map((key, index): ComposerCommand => ({
    key, group: index < 2 ? '添加文件' : '命令', label: key, icon: 'file', execute: noop,
    slashOnly: key === 'delegate-options' || key === 'new-project',
  }));
  const html = renderToStaticMarkup(h(ComposerCommands, { commands, onSelect: noop }));
  assert.equal(html.match(/pi-menu-pair/g)?.length, 2);
  assert.match(html, /工作方式.*常用命令/);
  assert.doesNotMatch(html, /normal|agents|mcp|<details|<summary|更多命令|当前项目|重开后只读汇总|delegate-options|new-project/);
  assert.deepEqual([...html.matchAll(/<small aria-hidden="true">\/([^<]+)/g)].map(match => match[1]), [
    'file', 'project', 'plan', 'goal', 'side', 'new', 'compact', 'delegate',
    'reload-instructions', 'export', 'handoff', 'fork',
  ]);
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
  assert.match(html, /按 ⌥ Enter/);
  assert.match(html, /恢复输入快捷键/);
});

test('only an actual screenshot source offers retake, never a filename lookalike', () => {
  const props = { id: 's', path: '截图-2026-01-05-bcdfe001.png', onRemove: noop };
  assert.doesNotMatch(renderToStaticMarkup(h(DraftChip, props)), /重新截取/);
  assert.match(renderToStaticMarkup(h(DraftChip, { ...props, source: 'app', retake: noop })), /窗口截图.*重新截取/);
});

test('restoring a connection keeps the draft visible without a manual step or an error', () => {
  const locked = { ...settings.profiles[0], locked: true };
  const html = compose({}, '', [], { ...settings, profiles: [locked] });
  assert.doesNotMatch(html, /pi-key-status|前往解锁|模型未解锁/);
  const pending = compose({}, '保留草稿', [], { ...settings, profiles: [{ ...locked, unlocking: true }] });
  assert.match(pending, /正在恢复模型连接/);
  assert.match(pending, /保留草稿/);
  assert.match(pending, /class="pi-send-button"[^>]*disabled/);
  assert.doesNotMatch(pending, /解锁|连接不可用|连接失败/);
});
