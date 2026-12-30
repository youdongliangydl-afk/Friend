import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FreefallActivity } from '../src/pi/doro-mac-types';
import { FreefallControls } from '../src/pi/renderer/FreefallControls';
import { FreefallPermission } from '../src/pi/renderer/FreefallPermission';
import { canViewOnce, permissionDeadline } from '../src/pi/renderer/DesktopScope';

const operation: FreefallActivity = {
  phase:'confirm', app:'库房', title:'盘点', token:'hidden-token', bundle:'dev.example',
  action:'核对总量', taskLabel:'汇总库存', scopeLabel:'仅盘点窗口', modelLabel:'示例模型 · 本机',
  perception:'controls', similarAction:'运算按键和读数', expiresAt:Date.now()+90_000,
};
const request: FreefallActivity = { ...operation, perceptionOnly:true, perception:'region',
  perceptionRegion:{ x:30,y:45,width:110,height:32,windowWidth:200,windowHeight:100 } };
const render = (activity: FreefallActivity) => renderToStaticMarkup(createElement(FreefallControls, { ownerId:'p', activity }));

test('One-off viewing exposes the bounded area and model before consent and never grants control', () => {
  assert.equal(canViewOnce(request),true);
  const html = render(request);
  assert.match(html,/盘点.*局部画面.*蓝框.*示例模型 · 本机.*仅此一次.*仅共享所选区域，禁止操作电脑.*拒绝.*允许看一次/s);
  assert.doesNotMatch(html,/允许本次任务|仅允许本次|允许后续操作|hidden-token|<img/);
  for (const change of [{ scopeLabel:'  ' }, { expiresAt:0 }, { modelLabel:undefined }, { uncertain:true },
    { perceptionRegion:undefined }, { perceptionRegion:{...request.perceptionRegion!,x:1000} },
    { perception:'window' as const }, { perception:'screen' as const }]) {
    assert.ok(!canViewOnce({...request,...change}));
    assert.match(render({...request,...change}),/disabled=""[^>]*>允许看一次/);
  }
});

test('Direct screen access shows source and destination with an independent stop control', () => {
  for (const [perception, source] of [['region','局部画面'],['window','窗口画面'],['screen','屏幕画面'],['controls','结构化控件']] as const) {
    const html = render({...request,perception,phase:'active',modelLabel:'示例模型 · 云端'});
    assert.ok(html.includes(source));
    assert.match(html,/正在感知.*停止感知.*示例模型 · 云端/s);
    assert.doesNotMatch(html,/停止操作|允许看一次|仅此一次|键鼠/);
  }
});

test('A task grant discloses expiry, revoke and independent sensitive-scene policy', () => {
  assert.match(render({...operation,allowSensitive:true}),/汇总库存.*仅盘点窗口.*敏感场景.*仅允许本次.*允许本次任务/s);
  assert.doesNotMatch(render(operation),/敏感场景/);
  const note = render({...operation,action:'个人 / 仓储 / 十二月库存 · 末尾追加一次',input:'纸箱 17\n纸袋 38',similarAction:undefined});
  assert.match(note,/十二月库存 · 末尾追加一次.*纸箱 17\n纸袋 38.*仅允许本次/s);
  assert.doesNotMatch(note,/允许本次任务|允许后续操作/);
  const session = (expiresAt:number) => renderToStaticMarkup(createElement(FreefallPermission,{ownerId:'p',compact:true,
    grant:{ token:'grant-id',app:'库房',title:'盘点',actions:['运算按键'],taskLabel:'汇总库存',expiresAt }}));
  const html = session(operation.expiresAt!);
  assert.match(html,/汇总库存.*盘点.*运算按键.*撤销授权/s);
  assert.ok(html.includes(permissionDeadline(operation.expiresAt)!));
  assert.doesNotMatch(session(0),/撤销授权|grant-id/);
});
