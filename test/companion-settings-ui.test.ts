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
const { CompanionSettings, CompanionWelcome, companionSettingsSections, companionWelcomeStep } =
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

test('skipping the optional questionnaire reaches separate proactive consent without granting access', (t) => {
  const { policy, view } = fixture(t);
  assert.equal(companionWelcomeStep(view().prefs), 'questionnaire');
  const questionnaire = renderToStaticMarkup(createElement(CompanionWelcome, { view: view(), run, onChat, onClose }));
  assert.match(questionnaire, /<button[^>]*type="button"[^>]*>跳过问卷<\/button>/);
  assert.match(questionnaire, /<button[^>]*type="submit"[^>]*>继续<\/button>/);
  assert.doesNotMatch(questionnaire, /开启均衡模式|aria-pressed="true"/);

  policy.update(owner, { welcome: 'skipped' });
  const prefs = view().prefs;
  assert.equal(companionWelcomeStep(prefs), 'consent');
  assert.equal(prefs.proactive, false);
  assert.equal(prefs.sensing, false);
  assert.deepEqual(prefs.modelGrants, {});
  assert.ok(Object.values(prefs.grants).every((grant) => !grant.enabled));
  const consent = renderToStaticMarkup(createElement(CompanionWelcome, { view: view(), run, onChat, onClose }));
  assert.match(consent, /开启均衡模式.*暂不开启/);
  assert.match(consent, /<dt>电脑感知<\/dt><dd>关闭<\/dd>/);
  assert.match(consent, /可能产生费用/);

  policy.update(owner, { proactive: false, proactiveConsent: 'declined' });
  assert.equal(companionWelcomeStep(view().prefs), undefined);
  assert.equal(renderToStaticMarkup(createElement(CompanionWelcome, { view: view(), run, onChat, onClose })), '');
});

test('onboarding reads saved answers and enabling proactive service is independent of sensing and data consent', (t) => {
  const { policy, view } = fixture(t);
  policy.update(owner, { welcome: 'complete', name: '林一', role: '设计', recentGoal: '核对示例演示', focus: ['工作与项目'] });
  const consent = renderToStaticMarkup(createElement(CompanionWelcome, {view: view(), run, onChat, onClose}));
  assert.match(consent, /林一，欢迎使用 Friend。/);
  assert.match(consent, /核对示例演示/);
  assert.equal(view().prefs.proactive, false);
  policy.update(owner, { proactive: true, proactiveConsent: 'granted', mode: 'balanced' });
  const prefs = view().prefs;
  assert.equal(companionWelcomeStep(prefs), undefined);
  assert.equal(prefs.mode, 'balanced');
  assert.equal(prefs.sensing, false);
  assert.deepEqual(prefs.modelGrants, {});
  assert.ok(Object.values(prefs.grants).every((grant) => !grant.enabled));
});

test('each Personal settings entry renders a single page with its real controls', (t) => {
  const { view } = fixture(t);
  const expected = {
    主动工作: '每日资源上限',
    主动偏好: '在主对话修改',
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
  policy.update(owner, { dailyLimit: 40_000, quietStart: 1320, quietEnd: 480, login: true, autoContext: false });
  const stored = view({used: 17_500, trayActive: false});
  const work = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'主动工作'}));
  assert.match(work, /1\.75<\/strong> 万 tokens.*4 万上限/);
  assert.match(work, /<progress[^>]*max="40000" value="17500"/);
  const reminders = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'主动提醒'}));
  assert.match(reminders, /每天 22:00 至次日 08:00/);
  const desktop = renderToStaticMarkup(createElement(CompanionSettings, {view: stored, run, onChat, section:'快捷键与后台'}));
  assert.match(desktop, /aria-label="登录时自动启动" aria-checked="true"/);
  assert.match(desktop, /aria-label="唤起时关联上下文" aria-checked="false"/);
  assert.match(desktop, /未显示/);
});
