import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { patchMacPolicy, restoreMacPolicy } from '../src/pi/doro-mac-policy';
import type { MacState } from '../src/pi/doro-mac-types';
import { computerCapabilities } from '../src/pi/renderer/computer-capabilities';
import { macChoiceLabels, macSection } from '../src/pi/renderer/mac-settings-search';

const original: MacState = {
  policy: {control:'off', mail:'off', visual:false},
  paused:false, accessibility:true, screenCapture:true,
  screenModel:{label:'示例甲', destination:'local', vision:true, granted:true, readable:true},
};

test('screen and sensitive settings can be found separately and never promote legacy grants', () => {
  for (const title of ['屏幕感知', '允许操作敏感场景']) assert.equal(macSection(title), title);
  const previous = restoreMacPolicy({control:'interact', mail:'draft', visual:true, foreground:true});
  const labels = macChoiceLabels({...original, policy:previous});
  assert.equal(labels.当前窗口截图, '已开启');
  assert.equal(labels.屏幕感知, '已关闭');
  assert.equal(labels.允许操作敏感场景, '已关闭');
  for (const screen of [false, true]) for (const sensitive of [false, true]) {
    const policy = patchMacPolicy(original.policy, {screenPerception:screen, allowSensitive:sensitive});
    const state = {...original, policy};
    assert.equal(computerCapabilities(state).off, !screen && !sensitive);
    assert.equal(computerCapabilities(state).screenReady, screen);
    assert.equal(macChoiceLabels(state).屏幕感知, screen ? '已开启' : '已关闭');
    assert.equal(macChoiceLabels(state).允许操作敏感场景, sensitive ? '已开启' : '已关闭');
    assert.equal(macChoiceLabels(state)['Freefall 前台操作'], '已关闭');
    assert.equal(macChoiceLabels(state).当前窗口截图, '已关闭');
    assert.equal(macChoiceLabels(state).当前窗口, '已关闭');
  }
});

test('an enabled preference alone never announces a usable image route', () => {
  const state = {...original, policy:patchMacPolicy(original.policy, {screenPerception:true})};
  const model = state.screenModel!;
  const cases: [Partial<MacState>, RegExp][] = [
    [{paused:true}, /暂停中/],
    [{screenCapture:false, accessibility:false}, /待系统授权/],
    [{screenCapture:false}, /录屏未授权/],
    [{screenModel:undefined}, /待核对模型/],
    [{screenModel:{...model, destination:'unknown'}}, /待核对模型/],
    [{screenModel:{...model, readable:false, granted:false}}, /待数据授权/],
    [{screenModel:{...model, vision:false}}, /不支持图片/],
    [{screenModel:{...model, granted:false}}, /待看图授权/],
  ];
  for (const [reason, message] of cases) {
    const unavailable = computerCapabilities({...state,...reason});
    assert.equal(unavailable.screenReady, false);
    assert.match(unavailable.screenStatus, message);
    assert.doesNotMatch(unavailable.screenStatus, /按需感知|可共享/);
  }
  assert.match(computerCapabilities(state).model, /示例甲 · 本机 · 视觉资料已授权/);
  const limited = computerCapabilities({...state, screenModel:{...model, destination:'remote', readable:false, granted:false}});
  assert.match(limited.model, /云端 · 应用信息或电脑感知授权不足/);
  assert.doesNotMatch(limited.model, /视觉资料未授权/);
});

test('model status omits the duplicate heading without hiding the destination or changing access', () => {
  const unavailable = {label:'当前模型不可用', destination:'unknown' as const, vision:false, granted:false, readable:false};
  const info = computerCapabilities({...original, screenModel:unavailable, policy:{...original.policy, screenPerception:true}});
  assert.equal(info.model, '不可用 · 去向待核对 · 授权待核对');
  assert.equal(info.screenReady, false);
  assert.match(info.screenStatus, /待核对模型/);
  assert.equal(unavailable.label, '当前模型不可用');
  for (const destination of ['local', 'remote'] as const) {
    const named = computerCapabilities({...original, screenModel:{...original.screenModel!, label:'当前模型不可用', destination}});
    assert.equal(named.model, '当前模型不可用 · ' + (destination === 'local' ? '本机' : '云端') + ' · 视觉资料已授权');
  }
});
