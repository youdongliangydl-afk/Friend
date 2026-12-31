import { strict as assert } from 'node:assert';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TextNote } from '../src/pi/text-memory-types';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { preferenceDirective } from '../src/pi/companion-opportunities';
import { FocusRules, changeRule } from '../src/pi/renderer/FocusRules';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { CompanionAbout } = await import('../src/pi/renderer/CompanionAbout');
const { observedPreferences } = await import('../src/pi/renderer/MemorySettings');
styles.deregister();

test('关于你保留称呼和原有资料，统一入口无标题设重点的快捷动作', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const owner = 'test';
  policy.update(owner, { name:'夏天', role:'资料整理', recentGoal:'校订问答', focus:['归档'], exclude:['旧通知'] });
  const props = {view: {owner, prefs:policy.get(owner), revision:1, profiles:[], used:0,
    preparations:[], goals:[], alerts:[], busy:false},
    run: async () => assert.fail('rendering should not change state'), onChat: () => assert.fail('unexpected navigation')};
  const about = renderToStaticMarkup(createElement(CompanionAbout, props));
  assert.match(about, /关于你.*记忆.*关注偏好.*不再学习.*称呼.*夏天.*资料整理.*校订问答/);
  const rules = renderToStaticMarkup(createElement(FocusRules, props));
  assert.match(rules, /重点关注.*归档.*不推荐.*旧通知/);
  assert.match(rules, /修改或删除 归档.*修改或删除 旧通知/);
  assert.doesNotMatch(about + rules, /设为重点|主动偏好|查看来源|你已指定|你明确说过|data-origin/);
});

test('其他偏好只取全局已接受的推测偏好，不提升项目、草稿、事实或本人修正', () => {
  const note: TextNote = { id:'p', version:1, scope:'global', scopeId:'*', topic:'饮品', kind:'preference',
    text:'常用热水', state:'accepted', evidence:[], origin:'inferred', updatedAt:123 };
  const visible = observedPreferences([note, {...note, scope:'session'}, {...note, scope:'project'}, {...note, state:'pending'},
    {...note, kind:'fact'}, {...note, origin:'corrected'}, {...note, origin:'explicit'}]);
  assert.deepEqual(visible, [note]);
});

test('规则原句随实际来源保存和删除，重开后无历史来源的老规则保持未知', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db, () => 42);
  const owner = 'test';
  db.prepare('INSERT INTO pi_companion_prefs (owner,data,revision) VALUES (?,?,1)').run(owner, JSON.stringify({
    name:'合成', focus:['存量重点'], exclude:['已过期'], proactive:false, welcome:'complete',
  }));
  assert.equal(policy.get(owner).preferenceOrigins, undefined);
  const quote = '以后重点留意会议议程。';
  policy.update(owner, {focus:['会议议程','存量重点']}, quote);
  const restored = new CompanionPolicy(db, () => 43);
  const after = restored.get(owner);
  assert.deepEqual(after.preferenceOrigins, [{field:'focus', index:0, at:42, quote}]);
  assert.throws(() => restored.update(owner, {preferenceOrigins:after.preferenceOrigins}));
  assert.throws(() => changeRule(after, 'focus', '', ' 已过期 '), /冲突/);
  assert.throws(() => changeRule(after, 'focus', '不存在', '变化'), /重新打开/);
  assert.throws(() => changeRule(after, 'focus', '', '存量重点'), /已经存在/);
  restored.update(owner, changeRule(after, 'focus', '会议议程', '项目跟进'));
  assert.deepEqual(restored.get(owner).preferenceOrigins, [{field:'focus', index:0, at:43}]);
  assert.deepEqual(restored.get(owner).focus, ['项目跟进','存量重点']);
  restored.update(owner, changeRule(restored.get(owner), 'focus', '项目跟进'));
  assert.equal(restored.get(owner).preferenceOrigins, undefined);
  assert.deepEqual(restored.get(owner).focus, ['存量重点']);
  assert.deepEqual(restored.get(owner).exclude, ['已过期']);
  assert.equal(restored.get(owner).name, '合成');
});

test('直接输入可改称呼和关注方向，引用、问句和复合请求不自动修改', () => {
  assert.deepEqual(preferenceDirective('以后叫我小溪。'), {action:'name',topic:'小溪'});
  assert.deepEqual(preferenceDirective('称呼我小林'), {action:'name',topic:'小林'});
  assert.deepEqual(preferenceDirective('以后不再推荐购物优惠'), {action:'exclude', topic:'购物优惠'});
  assert.deepEqual(preferenceDirective('帮我重点留意会议日程'), {action:'focus', topic:'会议日程'});
  for (const example of ['如果叫我小溪呢？', '他说“以后重点留意评审”', '以后叫我小溪，然后帮我写讲稿', '叫我起床', '叫我什么'])
    assert.equal(preferenceDirective(example), undefined);
});
