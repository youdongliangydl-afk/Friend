// Offline intent-tool boundary. Each output is injected explicitly. There is
// no model, ASR, native target selection, microphone or network in this suite.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DesktopDialogue } from '../src/pi/desktop-dialogue';
import { matchesVoiceApp, safeDesktopControl, voiceActionAllowed, voiceWindowPlan } from '../src/pi/freefall';
import { voiceDesktopPlan } from '../src/pi/freefall-voice';
import { matchesDesktopStep } from '../src/pi/freefall-plan';
import type { VoiceDispatch } from '../src/pi/voice-intent';

const task = (args:Record<string,unknown>):VoiceDispatch => ({kind:'task',route:'desktop',args});
const operate = (app:string, ...steps:Record<string,unknown>[]) => task({operation:'operate',app,steps});
const text = '在计算器点击数字 7';

test('037 desktop: neither a familiar phrase nor another route authorizes computer use', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const dialogue = new DesktopDialogue(db);
  for (const intent of [undefined, {kind:'query'} as const, {kind:'task',route:'agent'} as const, task({}),
    task({operation:'operate',app:'计算器',allowSensitive:true,steps:[{kind:'click',input:'7'}]})]) {
    const turn = dialogue.resolve('owner','voice-'+randomUUID(),'【语音转写】'+text,'current',intent);
    assert.equal(turn.voicePlan,undefined);
    assert.equal(turn.context,undefined);
  }
});

test('037 desktop: literal data and targets stay separate. Alternate syntax requires no phrase matching', () => {
  const app = '示例' + randomInt(1000,9999);
  const payload = '星期天，提醒我核对' + randomInt(100,999);
  const original = payload + '，这句留在' + app + '里面就行。';
  const plan = voiceDesktopPlan(original,operate(app,{kind:'type',input:payload}));
  assert.ok(plan);
  const active = voiceWindowPlan(plan,'org.example.editor',app,'示例');
  assert.ok(matchesDesktopStep(active,0,'mac_input',{action:'type',text:payload}));
  assert.ok(!matchesDesktopStep(active,0,'mac_input',{action:'type',text:payload+'。'}));
  assert.throws(()=>voiceWindowPlan(plan,'org.example.other','其他软件','示例'));
  assert.equal(voiceDesktopPlan('给笔记写上「文本编辑」。',operate('文本编辑',{kind:'type',input:'文本编辑'})), undefined);
  assert.equal(voiceDesktopPlan(original,operate(app,{kind:'type',input:'未口述内容'})), undefined);
  assert.equal(matchesVoiceApp('终端','com.apple.Terminal','终端'),false);
  assert.equal(voiceDesktopPlan(text,operate('计算器',{kind:'click',input:'8'})),undefined);
  assert.equal(voiceDesktopPlan('在计算器中点 17',operate('计算器',{kind:'click',input:'7'})),undefined);
  assert.equal(voiceDesktopPlan(text,operate('计算器',{kind:'click',input:'7',preauthorized:true})),undefined);
});

test('037 desktop: prices and split corrections come from source values and verified native results', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const dialogue = new DesktopDialogue(db);
  const invoke = (source:string,calculation:Record<string,unknown>,followup=false) =>
    dialogue.resolve('owner','voice-'+randomUUID(),source,'route',task({operation:'calculate',
      ...(followup ? {followup:true} : {app:'计算器'}),calculation}));
  const left = randomInt(101,200), right = 24;
  const source = '计算器那边，'+left+' 件，单件 '+right+' 元，总共呢？';
  const product = {left,operator:'×',right,unit:'元'};
  assert.equal(invoke(source,{...product,right:5}).voicePlan,undefined);
  assert.equal(invoke(source,{...product,expected:1}).voicePlan,undefined);
  assert.equal(invoke(source,{left:24,operator:'+',right:24}).voicePlan,undefined);
  const first = invoke(source,product);
  const total = left*right;
  const target = {pid:10,window:'A',bundleId:'com.apple.calculator',title:'计算器'};
  assert.equal(first.voicePlan?.calculation?.expected,total);
  assert.throws(()=>dialogue.verified(first,{...target,value:total+1}));
  const split = (count:number) => invoke('原先想分四组，现在六组。',{left:'total',operator:'÷',right:count,share:'组'},true);
  assert.equal(split(6).voicePlan,undefined);
  dialogue.verified(first,{...target,value:total});
  const next = split(6);
  assert.equal(next.voicePlan?.calculation?.expected,total/6);
  assert.equal(next.voicePlan?.steps.map(step=>step.input).join(''),'÷6=');
  assert.deepEqual(next.expectedTarget,{...target,display:String(total)});
  assert.throws(()=>dialogue.verified(next,{...target,window:'B',value:total/6}));
  assert.equal(split(3).voicePlan,undefined);
});

test('037 desktop: controls and read-only scope never inherit privileges from model output', () => {
  const plan = voiceDesktopPlan('这屏下沿有什么？',task({operation:'read',region:'bottom'}))!;
  assert.equal(plan.region,'bottom');
  assert.throws(()=>voiceActionAllowed(plan,'mac_input',{action:'click'},true,true,true));
  assert.throws(()=>voiceActionAllowed(plan,'mac_screenshot',{scope:'window'},true,false,false));
  assert.throws(()=>voiceActionAllowed(plan,'mac_note',{},true,true,true));
  const app = '报销面板';
  const source = app + '，支付，金额 50';
  const press = voiceDesktopPlan(source,operate(app,{kind:'click',input:'支付'}))!;
  assert.equal(safeDesktopControl('支付',source,true,true,voiceWindowPlan(press,'org.example.app',app)),false);
  assert.equal(voiceDesktopPlan(source,operate(app,{kind:'field',label:'支付',input:'50'})),undefined);
  assert.equal(voiceDesktopPlan(source,operate(app,{kind:'key',key:'return'})),undefined);
  const save = voiceDesktopPlan('记录.txt，文本编辑追加甲，保存。',task({operation:'operate',app:'文本编辑',title:'记录.txt',
    steps:[{kind:'append',input:'甲',save:true}]}))!;
  assert.throws(()=>voiceWindowPlan(save,'com.apple.TextEdit','文本编辑','乙.txt'));
  assert.throws(()=>voiceActionAllowed(save,'mac_insert',{text:'甲',save:true},false,true,true));
  assert.throws(()=>voiceActionAllowed(save,'mac_insert',{text:'乙',save:true},true,true,true));
});

test('037 desktop: a compound note may prepare a draft, never use that flag for sending', () => {
  const source = '备忘录里在开支末尾记下「材料待核实」，再给小王拟个邮件。';
  const note = {operation:'note',app:'备忘录',note:{action:'append',title:'开支',text:'材料待核实'}};
  const draft = {op:'draft',channel:'mail',recipient:'小王'};
  const plan = voiceDesktopPlan(source,task({...note,draft}));
  assert.equal(plan?.note?.action,'check');
  assert.equal(plan?.note?.text,'材料待核实');
  for (const op of ['direct','approve','send']) assert.equal(voiceDesktopPlan(source,task({...note,draft:{...draft,op}})),undefined);
  assert.throws(()=>voiceActionAllowed(plan!,'mac_input',{action:'click'},true,true,true));
});

test('037 desktop: launching one app cannot launch a later target or reorder app groups', () => {
  const source = '把台账打开记下甲，随后在工作簿写乙。';
  const first = {kind:'type',input:'甲'};
  const second = {app:'工作簿',kind:'type',input:'乙'};
  const plan = voiceDesktopPlan(source,task({operation:'operate',app:'台账',launch:true,steps:[first,second]}))!;
  assert.equal(voiceWindowPlan(plan,'org.example.first','台账').launch,true);
  assert.equal(voiceWindowPlan(plan,'org.example.last','工作簿').launch,false);
  assert.equal(voiceDesktopPlan(source,operate('台账',first,second,first)),undefined);
});
