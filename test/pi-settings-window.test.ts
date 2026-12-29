import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { desktopPrefs } from '../src/pi/preferences';
import type { Settings } from '../src/pi/shared';

const css = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { sections, settingsNavigation, suggestionQuery, searchableFields } = await import('../src/pi/renderer/SettingsPanel');
const { SuggestionSettings } = await import('../src/pi/renderer/SuggestionSettings');
const { ShortcutSettings } = await import('../src/pi/renderer/ShortcutSettings');
const { WakeShortcut } = await import('../src/pi/renderer/WakeShortcut');
css.deregister();

test('The primary settings groups retain every real destination and distinguish data actions', () => {
  const nav = settingsNavigation(sections);
  assert.deepEqual(nav.slice(0, 15).map(row => row.label), [
    '对话与输入', '外观', '提醒与免打扰', '快捷键',
    '主动工作', '资料来源', '电脑感知',
    '模型设置', '数据授权', '协作角色', 'MCP 工具',
    '归档会话', '存储空间', '导出与迁移', '清除个人数据',
  ]);
  assert.equal(new Set(nav.map(row => row.label)).size, nav.length);
  assert.deepEqual(new Set(nav.map(row => row.section)), new Set(sections.map(([, section]) => section)));
  assert.deepEqual(nav.filter(row => row.section === '数据管理').map(row => row.anchor), ['导出与迁移', '清除个人数据']);
  const reduced = settingsNavigation(sections.filter(([, name]) => name !== '数据管理' && name !== '主动工作'));
  assert.equal(reduced.some(row => row.section === '数据管理' || row.section === '主动工作'), false);
});

test('Exact suggestion queries reach only the two independent persisted switches', () => {
  for (const query of ['建议', '下一句', ' 下一步建议 ', '下一步建议卡片']) assert.ok(suggestionQuery(query));
  for (const query of ['', '模型建议', '代答']) assert.equal(suggestionQuery(query), false);
  const prefs = desktopPrefs({} as Settings);
  const markup = render(h(SuggestionSettings, {
    prefs: { ...prefs, nextSentence: false, nextStepCard: true }, busy: false, onlySuggestions: true, change() {},
  }));
  assert.equal(markup.match(/role="switch"/g)?.length, 2);
  assert.match(markup, /aria-label="下一句建议"[^>]*\/>/);
  assert.doesNotMatch(markup, /aria-label="下一句建议"[^>]*checked/);
  assert.match(markup, /aria-label="下一步建议卡片"[^>]*checked/);
  assert.doesNotMatch(markup, /倒计时后自动代答/);
  for (const label of ['下一句建议', '下一步建议卡片', '倒计时后自动代答', '关闭主窗口后继续在后台运行']) {
    assert.equal(searchableFields.find(field => field.label === label)?.section, '通用');
  }
});

test('The five common actions come first without duplicating secondary bindings or the full list', () => {
  const markup = render(h(ShortcutSettings, {
    prefs: desktopPrefs(), change: async () => true, wakeKey: 'Alt+Space',
    wakeControl: h(WakeShortcut, { value: 'Alt+Space', disabled: false, save: async () => true }),
  }));
  assert.match(markup, /唤起悬浮窗.*Work 全局搜索.*展开或收起侧栏.*会话内查找.*新建会话.*搜索快捷键/);
  for (const action of ['search', 'leftPanel', 'find', 'newTask']) {
    assert.equal(markup.split('id="shortcut-' + action + '"').length, 2);
  }
  assert.match(markup, /⌘K.*⌘⇧P/);
});
