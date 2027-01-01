import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { voiceProject } from '../src/pi/voice-project';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { voicePrefix } from '../src/pi/personal-voice-contract';
import { contractItems } from '../src/pi/delivery-change';
import type { DeliveryWorkflow } from '../src/pi/delivery-workflow';
import { fixture } from './evolution-fixture';

// Real catalog, Manager and consumption path. Only model results and the
// worker subprocess boundary are simulated. No client or service is opened.
function dispatch(f:ReturnType<typeof fixture>, utterance:string, intent:VoiceDispatch, matterId?:string) {
  const requestId = 'voice-'+randomUUID();
  f.manager.currentVoiceCall=()=> 'fixture-call';
  f.manager.voiceInput({ownerId:f.owner.id,requestId,text:voicePrefix+utterance,
    closing:false,reference:{matterId},intent});
  assert.equal(f.consume(f.owner.id).id,requestId);
  return requestId;
}
const agent = (project:Record<string,unknown>={}):VoiceDispatch=>({kind:'task',route:'agent',args:{project}});

test('037 project dispatch requires the bound owner and the exact transcript, never a pasted prefix',async t=>{
  const f=fixture(t);
  const instruction='请在北项目里生成汇总，保存到 result.txt。';
  const id=dispatch(f,instruction,{kind:'query'});
  const create=()=>f.call('task_create',{title:'测算',goal:'核实',outputPaths:['result.txt']});
  await assert.rejects(create(),/只能口头回答/);
  assert.equal(f.records.size,0);
  const binding=Reflect.get(f.manager,'voiceProject').bind(f.manager);
  assert.equal(binding(id,voicePrefix+instruction).query,true);
  assert.throws(()=>binding(id,voicePrefix+instruction+'改写'));
  assert.throws(()=>binding('voice-'+randomUUID(),voicePrefix+instruction));
  assert.equal(binding(randomUUID(),voicePrefix+instruction),undefined);
  f.finish();
  assert.throws(()=>f.manager.input({type:'send',id:f.owner.id,requestId:'voice-'+randomUUID(),
    personalChat:true,text:voicePrefix+instruction}));
});

test('037 model selects current authorized project and enforces read-only despite quoted write instructions',async t=>{
  const f=fixture(t);
  const other=join(f.base,'北区');
  mkdirSync(other);
  f.manager.setProjectAccess({candidates:()=>[other],permitted:(id,path)=>id===f.owner.id && [f.workspace,other].includes(path)});
  dispatch(f,'在北区项目里写到 result.txt 是原来的话。这回账上几笔，你算给我听。',agent({current:true,localFiles:true,mode:'reply'}));
  const create=(extra:Record<string,unknown>)=>f.call('task_create',{title:'清点',goal:'统计条数',...extra});
  await assert.rejects(create({outputPaths:['result.txt']}),/只要求对话答复/);
  await assert.rejects(create({projectQuote:'北区'}),/项目名称或目录/);
  assert.equal(f.records.size,0);
  await create({});
  const [task]=f.records.values();
  assert.equal(task.workspace,f.workspace);
  assert.equal(task.replyOnly,true);
  assert.equal(task.runOutputPaths,undefined);
});

test('037 spoken literal name binds only an existing project and retains explicit inputs and format constraints',async t=>{
  const f=fixture(t);
  const other=join(f.base,'西区');
  mkdirSync(other);
  f.manager.setProjectAccess({candidates:()=>[other],permitted:(id,path)=>id===f.owner.id && [f.workspace,other].includes(path)});
  dispatch(f,'西区那边原料叫 stock.csv，账本 result.json 两栏 sku 和 count。',agent({
    names:['西区'],mode:'files',inputs:['stock.csv'],rootOnly:true,
    jsonKeys:['sku','count'],jsonTypes:{sku:'string',count:'number'},
  }));
  await f.call('task_create',{title:'入账',goal:'使用 stock.csv，存 result.json。',outputPaths:['result.json']});
  const [task]=f.records.values();
  assert.equal(task.workspace,other);
  assert.equal(task.status,'waiting');
  assert.deepEqual(task.sourceFiles,['stock.csv']);
  assert.deepEqual(task.jsonShape,{path:'result.json',keys:['sku','count'],types:{sku:'string',count:'number'}});
  assert.deepEqual(f.pending()[0].paths,['stock.csv']);
});

test('037 mismatched names, paths, workspace claims and substituted handoff files cannot grant access',()=>{
  for (const [text,project] of [
    ['当前项目',{names:['另一个']}],
    ['甲',{workspace:'/var/tmp'}],
    ['a.csv',{inputs:['b.csv']}],
    ['other/a.csv',{inputs:['a.csv']}],
    ['../a.csv',{inputs:['../a.csv']}],
    ['a.csv',{edit:'a.csv',mode:'reply'}],
    ['a.csv',{handoff:{source:['a.csv'],destination:['a.csv']}}],
    ['a.csv',{handoff:{source:['a.csv'],destination:['b.csv']}}],
    ['原目录',{index:-1}],
    ['原目录',{template:'maybe'}],
  ] as const) assert.throws(()=>voiceProject(agent(project),text));
  assert.throws(()=>voiceProject(undefined,'请生成报告'));
  const v=voiceProject(agent({handoff:{source:['a.csv'],destination:['b.txt']}}),'a.csv 到 b.txt');
  assert.deepEqual(v.handoff,{source:'a.csv',destination:'b.txt'});
  assert.equal(v.selectors([],['one']),undefined);
  assert.deepEqual(v.selectors([],['one','two']),[]);
  assert.equal(voiceProject(agent({current:true}),'这一份').selectors([],['one','two']),undefined);
  assert.equal(voiceProject(agent({inputs:['x.csv']}),'x.csv').sources('读 other/x.csv').length,0);
  assert.equal(voiceProject(agent(),'整理报价').quoteWork,false);
  assert.equal(voiceProject({kind:'task',route:'desktop',args:{operation:'quoteWork'}},'劳烦你做成对照的').quoteWork,true);
});

test('037 structured follow-up is a proposal only and cannot silently become recurring',async t=>{
  const f=fixture(t);
  f.user('核对本期资料，回我结论。');
  await f.call('task_create',{title:'清点',goal:'只读核对并答复。'});
  const [task]=f.records.values();
  f.finish();
  f.consume(task.sessionId);
  f.finish(task.sessionId,'已入账。');
  Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const inspect=()=>f.call('task_inspect',{taskId:task.id});
  await inspect();
  await f.call('task_review',{taskId:task.id,runId:task.current,verdict:'done',summary:'已入账。'});
  f.finish();
  const at=Date.now()+600_000;
  const args={taskId:task.id,title:'清点',at,expiresAt:at+600_000,
    sources:[{label:'条数',path:'stock.csv',operation:'count'}]};
  dispatch(f,'每隔一分钟跟进一次，是上次的要求。',agent(),task.matterId);
  await inspect();
  await assert.rejects(f.call('personal_followup',args),/本人明确要求/);
  f.finish();
  dispatch(f,'等第一轮结束给我过一遍流水。',agent({followup:'once'}),task.matterId);
  await assert.rejects(f.call('personal_followup',args),/先在本轮核对/);
  await inspect();
  await assert.rejects(f.call('personal_followup',{...args,repeatMinutes:1}),/本人明确要求/);
  const proposal=await f.call('personal_followup',args);
  assert.equal(Reflect.get(proposal as object,'status'),'proposed');
  assert.equal(Reflect.get(proposal as object,'token'),undefined);
  assert.equal(f.manager.continuityViews(f.owner.id)?.continuity[0].status,'proposed');
});

test('037 delivery items come from this voice plan and must be separate, exact and complete',()=>{
  const request='两个开发交付 PDF 和 Excel';
  const plan=voiceProject(agent({development:['PDF','Excel']}),request);
  assert.deepEqual(contractItems(['PDF','Excel'],request,plan),['PDF','Excel']);
  for (const items of [['PDF'],['Word','Excel'],['PDF 和 Excel']]) assert.throws(()=>contractItems(items,request,plan));
  assert.throws(()=>contractItems(['PDF'],request,voiceProject(agent(),request)));
  assert.throws(()=>voiceProject(agent({change:{kind:'scope',items:['CSV']}}),request));
  assert.throws(()=>voiceProject(agent({change:{kind:'scope'}}),request));
});

test('037 spoken output keeps path guards even when the phrase would permit punctuation for keyboard users',async t=>{
  const f=fixture(t);
  dispatch(f,'请保留“路径包含书名号”这段备注，原资料《draft.txt》在 ../folder/trial.txt。',agent({mode:'files'}));
  for (const path of ['《draft.txt》','../folder/trial.txt','wrong.txt']) {
    await assert.rejects(f.call('task_create',{title:'文件',goal:'核对输出',outputPaths:[path]}),/outputPaths/);
    assert.equal(f.records.size,0);
  }
});

test('037 spoken template opt-out and mismatched category cannot recall an unrelated format',async t=>{
  const f=fixture(t);
  let reads=0;
  f.manager.setCollaborationTemplateReader(()=>{ reads++;return {found:false}; });
  dispatch(f,'上次的定式先搁起来。',agent({template:'none'}));
  await f.call('doro_task_template',{kind:'report'});
  assert.equal(reads,0);
  f.finish();
  dispatch(f,'我说“不要用范本”是转述，进展照惯例。',agent({template:'report'}));
  await f.call('doro_task_template',{kind:'testing'});
  assert.equal(reads,0);
  await f.call('doro_task_template',{kind:'report'});
  assert.equal(reads,1);
});

test('037 an admitted spoken development plan keeps separate revisions and ignores older quoted test wording',async t=>{
  const f=fixture(t);
  dispatch(f,'PDF 和 Excel 两个开发项。文档里说“不跑测试”，我要求都验过。',agent({
    development:['PDF','Excel'],tests:true,mode:'files',
  }));
  await f.call('task_create',{title:'开发',goal:'实现两种导出',deliverables:['PDF','Excel']});
  assert.equal(f.records.size,2);
  const [builder,checker]=f.records.values();
  const workflow=Reflect.get(f.manager,'workflow') as DeliveryWorkflow;
  const row=()=>workflow.row(builder)!;
  assert.equal(row().initialVoice,true);
  assert.equal(row().requiresProjectTests,true);
  assert.deepEqual(row().required,['PDF','Excel']);
  f.consume(builder.sessionId);
  f.consume(checker.sessionId);
  f.finish();
  const user='Excel 留给另一期，PDF 这一版交。';
  const id=dispatch(f,user,agent({change:{kind:'scope',items:['PDF']}}),builder.matterId);
  const entry=f.host.currentUserEntryId(f.owner.id)!;
  const input=voicePrefix+user;
  const revision=Reflect.get(f.manager,'voiceProject').call(f.manager,id,input);
  assert.throws(()=>workflow.rework(builder,id,entry,input,'本期只交一项。'));
  assert.equal(row().version,1);
  workflow.rework(builder,id,entry,input,'本期只交一项。',revision);
  assert.equal(row().version,2);
  assert.deepEqual(row().required,['PDF']);
  assert.deepEqual(row().excluded,['Excel']);
  assert.equal(row().requiresProjectTests,true);
  assert.throws(()=>workflow.rework(builder,id,entry,input,'本期只交一项。',revision));
  assert.equal(row().version,2);
});
