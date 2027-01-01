import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Session, Settings } from '../src/pi/shared';
import { safeConnectionError, safeModelMessage } from '../src/pi/renderer/model-errors';
import { builtinModes } from '../src/pi/mode-types';
import { defaultAgentProfiles, describeAgent } from '../src/pi/agent-profiles';
import { desktopPrefs, editColors } from '../src/pi/preferences';
import { paletteFor } from '../src/pi/renderer/appearance-palettes';
import { macAnchor, macChoiceLabels, macSettings } from '../src/pi/renderer/mac-settings-search';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { AccountKeyForm } = await import('../src/pi/renderer/AccountKeyForm');
const { FirstConnection } = await import('../src/pi/renderer/FirstConnection');
const { discoveredModels, ModelSettings } = await import('../src/pi/renderer/ModelSettings');
const { ShortcutSettings } = await import('../src/pi/renderer/ShortcutSettings');
const { AssistantPluginsPanel } = await import('../src/pi/renderer/AssistantPluginsPanel');
const { ExperimentsSettings } = await import('../src/pi/renderer/ExperimentsSettings');
const { ModeSettings } = await import('../src/pi/renderer/ModePicker');
const { AgentsSettings } = await import('../src/pi/renderer/AgentsSettings');
const { McpEditor } = await import('../src/pi/renderer/McpEditor');
const { ConversationSample } = await import('../src/pi/renderer/ConversationSample');
styles.deregister();

const settings: Settings = {
  permission: 'ask',
  defaultMode: 'steer',
  profiles: [],
  webProvider: 'duckduckgo',
  webConfigured: false,
};
const prefs = desktopPrefs(settings);
const done = async () => {};
const act = async () => ({});

test('Initial setup keeps the protocol selector and actions without static help or hidden disclaimers', () => {
  const setup = render(h(FirstConnection, { onDone: done }));
  assert.match(setup, /连接第一个模型<\/h1>.*?稍后设置/);
  assert.equal(setup.match(/<form\b/g)?.length, 1);
  assert.match(setup, /<form[^>]*aria-label="连接第一个模型"[^>]*aria-busy="false"/);
  assert.match(setup, /me-scroll.*基本连接.*选择供应商.*供应商名称.*API 协议.*服务地址.*type="password" required=""/);
  assert.match(setup, /aria-label="自定义请求头" aria-expanded="false".*id="[^"]+-headers"[^>]*hidden/);
  assert.match(setup, /aria-label="模型" aria-expanded="true".*型号 ID.*上下文窗口.*最大输出.*推理等级.*支持的附件/);
  assert.match(setup, /aria-label="高级设置" aria-expanded="false".*id="[^"]+-advanced"[^>]*hidden/);
  assert.match(setup, /me-footer.*稍后设置.*type="submit" disabled="".*测试连接并开始/);
  assert.match(setup, /<option[^>]+openai-completions[^>]*>OpenAI Chat Completions/);
  assert.doesNotMatch(setup, /共用这个默认模型|查看历史与交付|兼容 OpenAI|密钥加密保存在本机|model-scope|只测试文本连接|尚未验证/);
  assert.doesNotMatch(setup, /欢迎回来|解锁|配置详情|对象字段|布尔字段|思考模式|保存模型/);
});

test('custom address hints appear for invalid input and unknown gateways require a separate decision', () => {
  function form(baseUrl: string) {
    return render(h(AccountKeyForm, { route:{ provider:'custom', label:'', region:'', baseUrl, api:'openai-completions' },
      onChange:()=>{}, onConnect:()=>{}, busy:false }));
  }
  assert.doesNotMatch(form(''), /请用 HTTPS|请核对 |ma-warn|服务商 ·/);
  assert.match(form('http://example.invalid'), /role="alert">请用 HTTPS/);
  assert.match(form('https://example.invalid/?token=test'), /移除密钥/);
  assert.match(form('https://example.invalid'), /type="checkbox".*确认向 https:\/\/example\.invalid 发送 API Key 和所填请求头/);
  assert.doesNotMatch(form('http://localhost:8000'), /请用 HTTPS/);
});

test('connection failures preserve status while masking provider credentials and custom header values', () => {
  const action = {
    type: 'model', op: 'connect', apiKey: 'example+key',
    headers: { 'X-Project': 'example+key-and-project', 'X-Team': 'team 123' },
  } as const;
  const error = Error("Error invoking remote method 'act': Error: HTTP 401 · example+key-and-project example+key team 123");
  assert.equal(safeConnectionError(error, action), 'HTTP 401 · [已脱敏] [已脱敏] [已脱敏]');
  assert.equal(safeModelMessage('HTTP 401 · 1', { ...action, headers: { 'X-Revision': '1' } }), 'HTTP 401 · [已脱敏]');
  const legacy = safeModelMessage('HTTP 403  sk-mock123456 Bearer mocktoken https://user:pass@example.invalid?token=x');
  assert.match(legacy, /^HTTP 403 /);
  assert.doesNotMatch(legacy, /mock|user:pass|token=x/);
  assert.doesNotMatch(safeConnectionError('raw exception'), /raw/);
  assert.ok(safeModelMessage('x'.repeat(400), undefined, 160).length <= 160);
});

test('Only one distinct model ID is filled automatically after discovery', () => {
  assert.equal(discoveredModels().single, undefined);
  assert.deepEqual(discoveredModels(['one', 'one', '']), { choices: ['one'], single: 'one' });
  assert.deepEqual(discoveredModels(['one', 'two']), { choices: ['one', 'two'], single: undefined });
});

test('Mac aliases resolve to separate rows, and configured choices are independent of system permission', () => {
  const search = (q: string) =>
    macSettings
      .filter(({ label, terms }) => (label + ' ' + terms).toLowerCase().includes(q.toLowerCase()))
      .map((item) => item.anchor);
  for (const term of ['语音', '听写', '通话']) assert.deepEqual(search(term), ['语音模型']);
  assert.deepEqual(search('当前窗口'), ['当前窗口', '当前窗口截图']);
  assert.deepEqual(search('电脑操作'), ['电脑操作']);
  assert.deepEqual(search('freefall'), ['Freefall 前台操作']);
  assert.equal(macAnchor('插件'), false);
  assert.equal(macAnchor('语音模型'), true);
  const labels = macChoiceLabels({
    policy: { control: 'read', mail: 'off', visual: false },
    paused: false,
    accessibility: false,
    screenCapture: true,
  });
  assert.equal(labels.当前窗口, '读取');
  assert.equal(labels.当前窗口截图, '已关闭');
  assert.equal(labels.语音模型, '');
});

test('Empty plugin state offers both entry points and defers filters until a service exists', () => {
  const props = { owner: { id: 'owner' } as Session, act, manage: () => {} };
  const empty = render(h(AssistantPluginsPanel, { ...props, snapshot: { settings, sessions: [] } }));
  assert.match(empty, /添加技能.*添加 MCP/);
  assert.doesNotMatch(empty, /搜索插件|按状态筛选插件/);
  const full = render(
    h(AssistantPluginsPanel, {
      ...props,
      snapshot: {
        settings: { ...settings, resources: { skills: [], servers: ['index'] } },
        sessions: [],
      },
    }),
  );
  assert.match(full, /搜索插件.*按状态筛选插件/);
});

test('Keyboard settings show the two bindings before any editable controls', () => {
  const list = render(h(ShortcutSettings, { prefs, change: async () => true }));
  assert.match(
    list,
    /<details class="shortcut-more"><summary>更多<\/summary>.*?重置所有快捷键.*?清除所有快捷键.*?<\/details>/,
  );
  assert.match(list, /全局搜索.*?<kbd[^>]*>.*?<\/kbd><kbd[^>]*>/);
  assert.doesNotMatch(list, /pi-shortcut-delete|pi-shortcut-add|pi-shortcut-recording/);
});

test('Modes use the saved default, built-in role summaries adapt to edits, and editing starts collapsed', () => {
  const modes = render(
    h(ModeSettings, { modes: [...builtinModes], defaultId: 'ptc', onDefault: done, onRemove: done }),
  );
  assert.match(modes, /aria-pressed="true" aria-label="设为默认 PTC 模式"/);
  assert.doesNotMatch(modes, /mp-card|mp-usage/);
  const agents = render(
    h(AgentsSettings, { settings, act, onStartAgent: done, sessions: [], onOpenSession: done }),
  );
  assert.match(agents, /探索.*Explore.*执行.*Worker.*核验.*Verifier.*编辑角色.*发起新对话/);
  assert.doesNotMatch(agents, /<form/);
  const modified = describeAgent({ ...defaultAgentProfiles()[0], prompt: '只做内容归类', name: '归类' });
  assert.equal(modified.name, '归类');
  assert.equal(modified.description, '只做内容归类');
});

test('MCP starts in overview and advanced model settings replace the experimental early switch', () => {
  const overview = render(
    h(McpEditor, { empty: true, busy: false, perform: async () => true, saved: () => {} }),
  );
  assert.match(overview, /添加一个服务.*导入配置.*data-pref-anchor="完整 MCP JSON 配置".*编辑全局 MCP JSON/);
  assert.match(overview, /选择连接方式.*data-pref-anchor="本机服务".*本机服务.*data-pref-anchor="远程服务".*远程服务.*从已有配置导入/);
  assert.doesNotMatch(overview, /<textarea|保存并授权|配置本机|配置远程/);
  const experiments = render(h(ExperimentsSettings, { prefs, profiles: [], busy: false, change: () => {} }));
  assert.doesNotMatch(experiments, /提前自动压缩|压缩模型/);
  const overviewModels = render(h(ModelSettings, { settings, act }));
  assert.doesNotMatch(overviewModels, /上下文压缩|自动压缩阈值|手动压缩|压缩模型/);
  assert.match(overviewModels, /模型请求代理/);
});

test('Night preview follows the edited night palette while preserving day settings', () => {
  const initial = paletteFor(prefs, false);
  const next = { ...prefs, ...editColors(prefs, true, 'backgroundColor', '#123456') };
  const preview = render(
    h(ConversationSample, { palette: paletteFor(next, true, 'custom'), period: '夜间' }),
  );
  assert.deepEqual(paletteFor(next, false), initial);
  assert.match(preview, /--pi-paper:#123456/);
  assert.match(preview, /夜间预览/);
});

test('model services distinguish actual bindings, last connection results and withdrawn data grants', () => {
  const service = (id: string) => ({ id, active: id === 'chat', model: id, locked: false, baseUrl: 'https://' + id + '.invalid/v1' });
  const profiles = [
    { ...service('chat'), status: 'passed' as const },
    { ...service('advisor'), status: 'failed' as const },
    service('summary'),
  ];
  const page = (allowed: boolean) => render(h(ModelSettings, {
    act,
    settings: { ...settings, profiles, desktop: { advisorProfileId: 'advisor' } },
    access: {
      mainProfileId: 'chat',
      profiles: profiles.map(p => ({ ...p, label: p.model, identity: 'service-' + p.id })),
      prefs: { modelGrants: { 'service-summary': allowed ? ['chat'] : [] } },
    } as unknown as import('../src/pi/companion-contract').CompanionView,
    reviewAccess: () => {},
    searchAnchor: '压缩模型',
  }));
  const available = page(true);
  assert.match(available, /主对话.*上次连接成功.*核对权限.*默认顾问.*连接失败.*summary<\/small>.*连接待检查/);
  assert.doesNotMatch(available, /暂未使用/);
  for (const html of [available,page(false)]) assert.doesNotMatch(html, /压缩模型|压缩待核对|上下文压缩/);
});
