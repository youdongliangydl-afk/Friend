import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { classLabels, sourceLabels, type CompanionProps, type CompanionView } from '../src/pi/companion-contract';
import { CompanionPolicy } from '../src/pi/companion-policy';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { CompanionSettings, CompanionWelcome, FirstDeliveryOffer, companionSettingsSections, companionWelcomeStep } =
  await import('../src/pi/renderer/CompanionSettings');
styles.deregister();

const owner = 'settings-ui-example';
const run: CompanionProps['run'] = async () => assert.fail('Rendering settings must not invoke the host.');
const onChat = () => assert.fail('Rendering settings must not navigate.');
const onClose = () => assert.fail('Rendering onboarding must not close it.');

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const policy = new CompanionPolicy(db);
  function view(extra?: Partial<CompanionView>): CompanionView {
    return {
      owner, revision: policy.revision(owner), prefs: policy.get(owner), profiles: [],
      used: 0, preparations: [], goals: [], alerts: [], busy: false, ...extra,
    };
  }
  return { policy, view };
}

test('first use asks for an optional name only, skipping leads directly to chat', (t) => {
  const { policy, view } = fixture(t);
  policy.update(owner, { role: '设计', recentGoal: '核对演示', focus: ['工作与项目'] });
  assert.equal(companionWelcomeStep(view().prefs), 'questionnaire');
  const render = () => renderToStaticMarkup(createElement(CompanionWelcome, { view: view(), run, onChat, onClose }));
  const intro = render();
  assert.match(intro, /aria-label="你的称呼（可选）".*type="button".*跳过.*type="submit".*进入主对话/);
  assert.equal((intro.match(/<input/g) ?? []).length, 1);
  assert.doesNotMatch(intro, /required|设计|核对演示|工作与项目|主动工作|开启/);
  assert.equal(renderToStaticMarkup(createElement(FirstDeliveryOffer, { view: view(), run, onBudget: onChat })), '');

  policy.update(owner, { welcome: 'skipped' });
  const prefs = view().prefs;
  assert.equal(companionWelcomeStep(prefs), undefined);
  assert.equal(render(), '');
  assert.equal(prefs.proactiveConsent, undefined);
  assert.equal(prefs.proactive, false);
  assert.equal(prefs.sensing, false);
  assert.deepEqual(prefs.modelGrants, {});
  assert.ok(Object.values(prefs.grants).every((grant) => !grant.enabled));
  assert.deepEqual([prefs.role, prefs.recentGoal, prefs.focus], ['设计', '核对演示', ['工作与项目']]);
});

test('delivery offer explains before activation and respects a prior decision after pause', (t) => {
  const { policy, view } = fixture(t);
  const render = () => renderToStaticMarkup(createElement(FirstDeliveryOffer, { view: view(), run, onBudget: onChat }));
  policy.update(owner, { welcome: 'complete', name: '林一', focus: ['写作'] });
  assert.equal(companionWelcomeStep(view().prefs), undefined);
  assert.match(render(), /仅限已授权资料.*先不用.*查看开启方式/);
  assert.doesNotMatch(render(), />开启<|aria-modal/);
  assert.equal(view().prefs.proactive, false);
  policy.update(owner, { proactive: false, proactiveConsent: 'declined' });
  assert.equal(render(), '');
  policy.update(owner, { proactive: true, proactiveConsent: 'granted' });
  const prefs = view().prefs;
  assert.equal(render(), '');
  assert.ok(!('mode' in prefs));
  assert.deepEqual(prefs.focus, ['写作']);
  assert.equal(prefs.sensing, false);
  assert.deepEqual(prefs.modelGrants, {});
  assert.ok(Object.values(prefs.grants).every((grant) => !grant.enabled));
  policy.update(owner, { proactive: false });
  assert.equal(render(), '');
});

test('each Personal settings entry renders a single page with its real controls', (t) => {
  const { view } = fixture(t);
  const expected = {
    主动工作: '每月总预算',
    主动提醒: '紧急事项提醒',
    应用与服务: '读取范围',
    电脑感知: '主动感知（L3）',
    外部模型: '当前数据范围',
    数据管理: '清空助理数据',
    快捷键与后台: '登录时自动启动',
  };
  assert.deepEqual(companionSettingsSections.map(([, section]) => section), Object.keys(expected));
  for (const [, section] of companionSettingsSections) {
    const html = renderToStaticMarkup(createElement(CompanionSettings, {view: view(), run, onChat, section}));
    assert.equal((html.match(/<h1>/g) ?? []).length, 1, section);
    assert.ok(html.includes(expected[section]), section);
  }
});

test('all six services appear while background monitoring defaults off after read authorization', (t) => {
  const { policy, view } = fixture(t);
  policy.source(owner, 'lark', true, 'oc_settingsSynthetic');
  function renderSources() {
    return renderToStaticMarkup(createElement(CompanionSettings, {view: view(), run, onChat, section: '应用与服务'}));
  }
  const html = renderSources();
  for (const label of Object.values(sourceLabels)) assert.ok(html.includes(label));
  assert.match(html, /oc_settingsSynthetic/);
  assert.match(html, /aria-label="飞书主动关注" aria-checked="false"/);
  assert.match(html, /读取尚未核对/);
  assert.doesNotMatch(html, /已连接/);
  policy.source(owner, 'lark', true, 'oc_settingsSynthetic', true);
  assert.match(renderSources(), /aria-label="飞书主动关注" aria-checked="true"/);
});

test('sensing records show access metadata without copying transient text or screenshots', (t) => {
  const { policy, view } = fixture(t);
  policy.update(owner, { sensing: true, suspended: true });
  const at = Date.now();
  const html = renderToStaticMarkup(createElement(CompanionSettings, {
    view: view({
      sensingHistory: [{name:'示例应用', bundle:'com.example.settings', level:'content', at}, {name:'敏感页面', at, skipped:true}],
      contexts: [{name:'示例应用', bundle:'com.example.settings', text:'transient window data', image:'transient pixels', at}],
    }),
    run, onChat, section: '电脑感知', searchAnchor: '感知记录',
  }));
  assert.match(html, /感知已暂停.*立即恢复/);
  assert.match(html, /示例应用.*获准窗口内容.*排除来源/);
  assert.match(html, /敏感页面.*已跳过/);
  assert.doesNotMatch(html, /transient window data|transient pixels/);
});

test('external model permissions display the actual destination and never fall back from an unavailable requested profile', (t) => {
  const { policy, view } = fixture(t);
  const ready = {id:'backup', label:'示例备用模型', identity:'a'.repeat(64), active:true};
  policy.model(owner, ready.identity, ['chat']);
  const html = renderToStaticMarkup(createElement(CompanionSettings, {
    view: view({mainProfileId:'unavailable', profiles:[ready]}), run, onChat, section:'外部模型', modelRequest:'unavailable',
  }));
  for (const label of Object.values(classLabels)) assert.ok(html.includes(label));
  assert.match(html, /当前配置的模型不可用/);
  assert.match(html, /请选择可用的模型服务/);
  assert.doesNotMatch(html, /已授权 1 类数据|示例备用模型的数据用途/);

  const selected = renderToStaticMarkup(createElement(CompanionSettings, {
    view: view({mainProfileId:ready.id, profiles:[ready]}), run, onChat, section:'外部模型', modelRequest:ready.id,
  }));
  assert.match(selected, /已授权 1 类数据/);
  assert.match(selected, /aria-label="示例备用模型的数据用途"/);
});

test('usage, quiet hours and desktop state render saved values', (t) => {
  const { policy, view } = fixture(t);
  policy.update(owner, { monthlyLimit: 40_000, quietStart: 1320, quietEnd: 480, login: true, autoContext: false });
  const stored = view({used: 17_500, trayActive: false});
  const work = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'主动工作'}));
  assert.match(work, /已用 <b>0\.0175<\/b>.*剩余 <b>0\.0225<\/b>/);
  assert.match(work, /<progress[^>]*max="40000" value="17500"/);
  const reminders = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'主动提醒'}));
  assert.match(reminders, /每天 22:00 至次日 08:00/);
  const desktop = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'快捷键与后台'}));
  assert.match(desktop, /aria-label="登录时自动启动" aria-checked="true"/);
  assert.match(desktop, /aria-label="唤起时关联上下文" aria-checked="false"/);
  assert.match(desktop, /未显示/);
});

test('monthly budget shows the matching live receipt, remaining amount and local reset date in one card', t => {
  const {policy,view} = fixture(t);
  const resetAt = new Date(2027,0,1).getTime();
  const render = (monthlyLimit: number | undefined, reserved = 0) => {
    policy.update(owner,{monthlyLimit});
    return renderToStaticMarkup(createElement(CompanionSettings, {
      view: view({used:3_200_000, reserved, resetAt}), run, onChat, section:'主动工作', openScope: onChat,
    }));
  };
  const budget = render(10_000_000);
  assert.match(budget, /每月总预算.*12 月 1 日 – 12 月 31 日.*value="10".*百万 Token \/ 月.*1,000 万 Token/);
  assert.match(budget, /已用 <b>3\.2<\/b>.*剩余 <b>6\.8<\/b>.*1 月 1 日重置/);
  assert.match(budget, /工作范围.*已授权资料.*管理来源.*调整提醒.*主动工作的模型/);
  assert.doesNotMatch(budget, /今日用量|每日资源上限|节制|均衡|积极|推荐节奏/);
  assert.match(render(16_000_000), /剩余 <b>12\.8<\/b>/);
  assert.match(render(10_000_000, 500_000), /预留 <b>0\.5<\/b>.*剩余 <b>6\.3<\/b>/);
  assert.match(render(3_000_000), /剩余 <b>0<\/b>.*本月预算已用完/);
  assert.match(render(0), /预算为 0，主动工作暂停/);
  assert.match(render(undefined), /剩余 <b>不限<\/b>/);
});
