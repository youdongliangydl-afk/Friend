import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CallModel } from '../src/pi/renderer/PersonalVoice';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { VoiceBar, personalComposerView } = await import('../src/pi/renderer/PersonalVoice').finally(() => styles.deregister());

function call(overrides: Partial<CallModel> = {}): CallModel {
  return {
    state: { type: 'state', ownerId: 'personal', token: 'fixture', mode: 'speaking', label: '助理在说', subtitle: '核对完成。' },
    manual: '', error: '', retry: '', startAt: Date.now()-10_000, focus: false, active: true, notice: false, privateStep: false, approval:undefined,
    decideApproval:async()=>{},
    level: {current: 0}, call: async () => ({}), draft: async () => {}, setFocus() {}, setReader() {},
    begin: async () => {}, start() {}, startInvitation() {}, invitation: undefined, dismiss() {}, settings() {}, revealChat() {}, reader: undefined, ...overrides,
  };
}

test('focus keeps its caption ahead of one accessible action group', () => {
  const html = renderToStaticMarkup(createElement(VoiceBar, { call: call({ focus: true }) }));
  assert.doesNotMatch(html, /随时可以插话|pv-interrupt-hint/);
  assert.match(html, /pv-large.*核对完成。.*pv-actions.*只停播.*静音.*收起专注.*结束通话/s);
  assert.equal(html.match(/aria-label="结束通话"/g)?.length, 1);
});

test('a live preview owns the only call controls and can return to focus', () => {
  const live = call({ reader: { reportId:'report', taskId:'task', runId:'run' } });
  assert.equal(renderToStaticMarkup(createElement(VoiceBar, { call: live })), '');
  const html = renderToStaticMarkup(createElement(VoiceBar, { call: live, floating: true }));
  assert.match(html, /pv-float.*只停播.*静音.*专注模式.*结束通话/s);
  assert.doesNotMatch(html, /pv-large/);
});

test('switching to a narrow floating preview keeps manual review and never grants consent', () => {
  const html = renderToStaticMarkup(createElement(VoiceBar, {
    call: call({ manual:'请核对文件范围。', state:{type:'state',mode:'muted',label:'已静音',ownerId:'personal',token:'fixture'} }),
    floating: true,
  }));
  assert.match(html, /恢复通话.*结束通话.*请核对文件范围。.*取消操作.*转为文字草稿/s);
  assert.doesNotMatch(html, /只停播|确认发送|确认执行|尚未执行|发送前请核对对象与范围/);
});

test('the host approval shows the current action and bound target without revealing its id',()=>{
  const approval={id:'opaque-signal',label:'永久删除 12 份文件？',target:'上个月的旧版导出',confirmLabel:'永久删除'};
  const html = renderToStaticMarkup(createElement(VoiceBar, { call:call({approval,manual:'old draft',focus:true}) }));
  assert.match(html,/等你确认.*永久删除 12 份文件？.*上个月的旧版导出.*取消.*永久删除/s);
  assert.doesNotMatch(html,/opaque-signal|old draft|转为文字草稿/);
  const hidden = renderToStaticMarkup(createElement(VoiceBar,{call:call({approval, privateStep:true})}));
  assert.match(hidden,/通话已暂停/);
  assert.doesNotMatch(hidden,/上个月|永久删除/);
});

test('a live Personal call folds only its current Work confirmation, keeping the full scope and all other decisions',()=>{
  const pending=[
    {id:'payment',kind:'approval',critical:true,title:'相同',detail:'30'},
    {id:'files',kind:'approval',critical:true,title:'相同',detail:'36'},
    {id:'question',kind:'question',title:'时间',detail:'明天'},
  ];
  const view={session:{id:'personal',kind:'assistant'},pending} as import('../src/pi/shared').View;
  const targets=Array.from({length:36},(_,i)=>'旧版导出/'+(i+1)+'.csv');
  const approval={id:'ui-token',pendingId:'files',label:'永久删除 36 份文件？',target:'旧版导出',targets};
  const current=call({approval});
  const shown=personalComposerView(view,current);
  assert.deepEqual(shown.pending.map(p=>p.id),['payment','question']);
  assert.equal(view.pending.length,3);
  for(const model of [undefined,call(),call({approval,active:false}),call({approval,privateStep:true}),
    call({approval,notice:true}),call({approval:{...approval,pendingId:undefined}}),
    call({approval:{...approval,pendingId:'stale'}}),call({approval:{...approval,pendingId:'question'}}),
    call({approval,state:{...current.state!,ownerId:'another'}}),call({approval,state:{...current.state!,mode:'muted'}})])
    assert.equal(personalComposerView(view,model),view);
  const html=renderToStaticMarkup(createElement(VoiceBar,{call:current}));
  assert.match(html,/查看明细/);assert.equal(html.match(/<li>/gu)?.length,36);
  assert.doesNotMatch(html,/delete_files|ui-token|MCP|等待批准/);
});

test('036 a consumed voice decision does not flash back while the main conversation is refreshing',()=>{
  const pending=[
    {id:'old-files',kind:'approval',critical:true,title:'相同',detail:'36'},
    {id:'new-files',kind:'approval',critical:true,title:'相同',detail:'12'},
    {id:'ordinary',kind:'approval',title:'相同',detail:'36'},
    {id:'question',kind:'question',title:'改期',detail:'时间'},
  ];
  const view={session:{id:'personal',kind:'assistant'},pending} as import('../src/pi/shared').View;
  for(const active of [true,false]){
    const model=call({active,settled:{ownerId:'personal',id:'old-files'}});
    assert.deepEqual(personalComposerView(view,model).pending.map(r=>r.id),['new-files','ordinary','question']);
    assert.equal(personalComposerView(view,call({active,settled:{ownerId:'other',id:'old-files'}})),view);
    assert.equal(personalComposerView(view,call({active,settled:{ownerId:'personal',id:'question'}})),view);
  }
  assert.equal(view.pending.length,4);
});
