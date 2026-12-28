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
const { ComposerCommands } = await import('../src/pi/renderer/ComposerCommands');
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

test('the add menu pairs attachments and work modes, groups commands and omits settings and normal mode', () => {
  const commands = ['file', 'project', 'plan', 'goal', 'normal', 'agents', 'mcp', 'side', 'compact', 'reload-instructions']
    .map((key, i): ComposerCommand => ({
      key, group: i < 2 ? '添加文件' : '命令', label: key, icon: 'file', execute: noop,
    }));
  const html = renderToStaticMarkup(h(ComposerCommands, { commands, onSelect: noop }));
  assert.equal(html.match(/pi-menu-pair/g)?.length, 2);
  assert.match(html, /工作方式.*常用命令.*<details>.*更多命令.*\/reload-instructions/);
  assert.doesNotMatch(html, /normal|agents|mcp/);
  const slash = renderToStaticMarkup(h(ComposerCommands, { commands: [commands[2]], slash: true, onSelect: noop }));
  assert.match(slash, /role="option".*\/plan/);
  assert.doesNotMatch(slash, /<details>/);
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
