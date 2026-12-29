import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { type CompanionView } from '../src/pi/companion-contract';
import { CompanionPolicy } from '../src/pi/companion-policy';
import type { CompanionSettingsSection } from '../src/pi/renderer/CompanionSettings';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format:'module', source:'', shortCircuit:true };
    return next(url, context);
  },
});
const { CompanionSettings } = await import('../src/pi/renderer/CompanionSettings');
styles.deregister();

const owner = 'synthetic-assistant';
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const policy = new CompanionPolicy(db);
  return {
    policy,
    render(section: CompanionSettingsSection, extra: Partial<CompanionView> = {}, modelRequest?:string) {
      return renderToStaticMarkup(createElement(CompanionSettings, {
        view: {
          owner, prefs: policy.get(owner), revision: policy.revision(owner), profiles: [],
          used: 0, preparations: [], goals: [], alerts: [], busy: false, ...extra,
        }, section, modelRequest,
        run: async () => assert.fail('Rendering must not trigger actions.'),
        onChat: () => assert.fail('Rendering must not navigate.'),
      }));
    },
  };
}

test('partial read failure is listed separately, keeps revocation and disables only unverified expansion', t => {
  const { policy, render } = fixture(t);
  const scope = 'oc_first\noc_second';
  policy.source(owner, 'lark', true, scope);
  policy.watchObjects(owner, 'lark', scope, ['oc_first']);
  const html = render('应用与服务', {
    sourceStatus:{lark:'部分来源不可用 · 会话读取失败'},
    sourceChecks:{lark:{checked:[0],failed:[1]}},
  });
  assert.match(html, /部分可用.*读取范围.*oc_first.*可读.*连接异常.*oc_second.*重新连接.*撤销授权.*主动关注.*修改与外发/s);
  assert.match(html, /aria-label="飞书主动关注 · oc_first" aria-checked="true"/);
  assert.match(html, /aria-label="飞书主动关注 · oc_second" aria-checked="false" disabled/);
  assert.equal((html.match(/>可读</g) ?? []).length, 1);
  assert.doesNotMatch(html, /已连接/);
});

test('sensing grows from master toggle to one app at a time and distinguishes manual from timed pause', t => {
  const { policy, render } = fixture(t);
  const apps = [{name:'样例', bundle:'com.example.sample', level:'app' as const, vision:false}];
  policy.update(owner, {apps});
  assert.doesNotMatch(render('电脑感知'), /可见范围|应用规则|手动暂停|预览文字/);
  policy.update(owner, {sensing:true});
  assert.match(render('电脑感知'), /手动暂停.*暂停 1 小时.*应用规则.*只能看到应用名称.*最近活动/s);
  policy.update(owner, {suspended:true});
  const manual = render('电脑感知');
  assert.match(manual, /需手动恢复.*立即恢复.*最近活动.*应用规则/s);
  assert.doesNotMatch(manual, /自动恢复|选择已授权窗口/);
  policy.update(owner, {suspended:false, suspendedUntil:Date.now()+3_600_000});
  const timed = render('电脑感知');
  assert.match(timed, /\d+:\d+ 自动恢复/);
  assert.doesNotMatch(timed, /需手动恢复/);
});

test('the matrix reads five categories for each real model identity and a deep link edits only that identity', t => {
  const { policy, render } = fixture(t);
  const profiles = [
    {id:'a', label:'服务甲', identity:'a'.repeat(64), active:true},
    {id:'b', label:'服务乙', identity:'b'.repeat(64), active:false},
  ];
  policy.model(owner, profiles[0].identity, ['chat']);
  policy.model(owner, profiles[1].identity, ['memory', 'context']);
  const html = render('外部模型', {profiles});
  assert.equal((html.match(/scope="row"/g) ?? []).length, 5);
  assert.equal((html.match(/data-allowed=/g) ?? []).length, 10);
  assert.match(html, /服务甲 · 对话与附件 · 允许.*服务乙 · 对话与附件 · 关闭/s);
  assert.match(html, /服务甲 · 电脑感知 · 关闭.*服务乙 · 电脑感知 · 允许/s);
  assert.doesNotMatch(html, /role="switch"/);
  const edit = render('外部模型', {profiles}, 'b');
  assert.match(edit, /服务乙的数据用途/);
  assert.doesNotMatch(edit, /服务甲/);
  assert.equal((edit.match(/aria-checked="true"/g) ?? []).length, 2);
});

test('day band is empty when disabled, splits across midnight and renders a single interval on the same day', t => {
  const { policy, render } = fixture(t);
  const segments = () => render('主动提醒').match(/<i style="left:[^"]+/g) ?? [];
  assert.deepEqual(segments(), []);
  policy.update(owner, {quietStart:1080,quietEnd:360});
  assert.deepEqual(segments(), ['<i style="left:0%;width:25%', '<i style="left:75%;width:25%']);
  policy.update(owner, {quietStart:360,quietEnd:1080});
  assert.deepEqual(segments(), ['<i style="left:25%;width:50%']);
  policy.update(owner, {quietStart:1080,quietEnd:0});
  assert.deepEqual(segments(), ['<i style="left:75%;width:25%']);
});
