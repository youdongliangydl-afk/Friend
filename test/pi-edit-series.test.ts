import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { EditSeries } from '../src/pi/edit-series';

const path = 'fixture.ini', id='read_0';
const sha = (s:string) => createHash('sha256').update(s).digest('hex');
const example = '甲=1\n乙=1\n丙=2\n';
const edits = [{oldText:'甲=1',newText:'甲=15'},{oldText:'乙=1',newText:'乙=9'}];
const call = (args:object={path,edits}, overrides:object={}) =>
  ({type:'toolCall', name:'edit', id:'txn', arguments:args, ...overrides}) as ToolCall;
const reply = (part:ToolCall, overrides:object={}) =>
  ({role:'assistant',api:'openai-completions',stopReason:'toolUse',usage:{input:100,output:20},
    content:[{type:'thinking',thinking:'before'},part],...overrides}) as AssistantMessage;
function fixture(text=example) {
  let revision = 1;
  const series = new EditSeries(()=>revision);
  const hash=sha(text);
  const value={path,size:Buffer.byteLength(text),sha256:hash,offset:0,content:text};
  const read=reply(call({path},{id,name:'read'}));
  const receipt={role:'toolResult',toolName:'read',toolCallId:id,isError:false,
    details:{tool:'read',status:'ok',file:path,callId:id,hash,...value},
    content:[{type:'text',text:JSON.stringify(value)}]};
  const history = [read,receipt] as AgentMessage[];
  series.read(id,path,hash,'object0');
  return {series,history,read,receipt,value,bump:()=>revision++};
}
function prepared() {
  const f=fixture();
  const source=f.series.source(f.history)!;
  assert(source);
  const original=reply(call());
  const adapt=f.series.bind(source,f.history);
  const result=adapt(original);
  const children=result.content.filter(c=>c.type==='toolCall');
  return {...f,original,result,children,adapt};
}

test('only a fresh complete read can arm exactly one proposal, never a truncated or remote receipt',()=>{
  const {series,history}=fixture();
  assert(series.source(history));assert.equal(series.source(history),undefined);
  assert.equal(new EditSeries(()=>1).source(history),undefined);
  const {receipt,read,value}=fixture();
  for (const other of [
    {...receipt,isError:true}, {...receipt,toolCallId:'different'}, {...receipt,nestedCalls:[]},
    ...[{hash:'fake'},{priorWorkspace:true},{status:'unknown'},{truncated:true},{documentText:{}}]
      .map(details=>({...receipt,details:{...receipt.details,...details}})),
    ...[{path:'different'},{offset:1},{sha256:'x'},{content:'x'},{size:1},{nextOffset:2}]
      .map(fields=>({...receipt,content:[{type:'text',text:JSON.stringify({...value,...fields})}]})),
  ]) assert.equal(fixture().series.source([read,other] as AgentMessage[]),undefined);
  for (const items of [[receipt],[read,receipt,{role:'user',content:'go'}],
      [{...read,content:[...read.content,call()]},receipt]]) {
    assert.equal(fixture().series.source(items as AgentMessage[]),undefined);
  }
});

test('normalization keeps usage, thinking, order and origin without mutating the provider response',()=>{
  const {original,result,children,adapt}=prepared();
  assert.equal(result.usage,original.usage);
  assert.equal(result.content[0],original.content[0]);
  assert.deepEqual(children,[call({path,...edits[0]}),call({path,...edits[1]},{id:'txn_e2'})]);
  assert.deepEqual(Reflect.get(result,'forestEditGroup'),{id:'txn',count:2});
  assert.deepEqual(original,reply(call()));
  assert.equal(adapt(original),original);
});

test('reject overlap, cross-step dependencies, ambiguity, extra keys, invalid ids and protocol changes',()=>{
  for(const args of [
    {path,edits:[edits[0],{...edits[1],newText:'bad\0value'}]},{path,edits:[]},{path,edits:[...edits,...edits]},{path,edits,oldText:'甲=1',newText:'坏'},
    {path,edits:[edits[0],{oldText:'甲=15',newText:'final'}]},
    {path,edits:[edits[0],{oldText:'甲=',newText:'other'}]},
    {path,edits:[{...edits[0],newText:'乙=1'},edits[1]]},
    {path,edits:[{oldText:'=1',newText:'=9'}]},{path,edits:[{...edits[0],extra:true}]},
    {path,edits:[{oldText:'丙=2',newText:'丙=2'}]},
    {path,edits:[{...edits[0],newText:'\udc00'}]},{path,edits:[{...edits[0],newText:'x'.repeat(2097152)}]},
    {path:'other',edits},{path,edits,project:'previous'},{path,...edits[0]},
  ]){
    const {series,history}=fixture();
    const message=reply(call(args));
    assert.equal(series.bind(series.source(history)!,history)(message),message);
  }
  for(const message of [
    reply(call(),{stopReason:'length'}),reply(call(),{api:'anthropic-messages'}),
    reply(call(),{content:[call(),call({path,...edits[1]})]}),
    ...[{id:'read_0'},{id:'bad id'},{argumentsError:'partial'},{namespace:'plugin'},{thoughtSignature:'signed'}]
      .map(p=>reply(call(undefined,p)))]) {
    const {series,history}=fixture();
    assert.equal(series.bind(series.source(history)!,history)(message),message);
  }
  const {series,history}=fixture('ababa');
  const overlapping=reply(call({path,edits:[{oldText:'aba',newText:'a'}]}));
  assert.equal(series.bind(series.source(history)!,history)(overlapping),overlapping);
});

test('state advances only after a committed receipt and exact file version, rejection or changed authority stops later items',()=>{
  const after=example.replace('甲=1','甲=15');
  const last=after.replace('乙=1','乙=9');
  const success={status:'ok' as const,callId:'txn',tool:'edit',file:path,beforeHash:sha(example),afterHash:sha(after),applied:true,afterIdentity:sha('object1')};
  const {series,children,bump}=prepared();
  series.check('txn',children[0].arguments);
  series.verify('txn','object0',sha(example),sha(after));
  assert.throws(()=>series.verify('txn','swap',sha(example),sha(after)),/版本/);
  assert.throws(()=>series.verify('txn','object0',sha(example),sha(last)),/版本/);
  assert.throws(()=>series.check('txn_e2',children[1].arguments),/失效/);
  series.finish(success);
  series.check('txn_e2',children[1].arguments);
  series.verify('txn_e2','object1',sha(after),sha(last));
  assert.throws(()=>series.verify('txn_e2','object0',sha(after),sha(last)),/版本/);
  bump();assert.throws(()=>series.check('txn_e2',children[1].arguments),/失效/);
  for(const patch of [{replayed:true},{file:'other'},{callId:'xxx'},{afterIdentity:undefined},{afterHash:sha(last)},
     {applied:false},...(['unknown','superseded','cancelled','rejected','conflict','error'] as const).map(status=>({status}))]){
    const other=prepared();
    other.series.finish({...success,...patch});
    assert.throws(()=>other.series.check('txn_e2',children[1].arguments),/失效/);
  }
});

test('cross-model history keeps long proposal ids and every tool result distinct',async()=>{
  const {convertMessages}=await import('@earendil-works/pi-ai/api/openai-completions');
  for (const n of [37,38,40,64,120]) {
    const {series,history}=fixture();
    const original=reply(call(undefined,{id:'x'.repeat(n)}),{provider:'ark',model:'first'});
    const result=series.bind(series.source(history)!,history)(original);
    const calls=result.content.filter(c=>c.type==='toolCall');
    assert.equal(calls.length,2);
    const model={provider:'openai',id:'next',input:['text'],api:'openai-completions'} as Parameters<typeof convertMessages>[0];
    const projected=convertMessages(model,normalizeContext({messages:[result,...calls.map(c=>({
      role:'toolResult' as const,toolName:'edit',toolCallId:c.id,isError:false,timestamp:10,
      content:[{type:'text' as const,text:'ok'}]
    }))]}),{} as Parameters<typeof convertMessages>[2]);
    const ids=projected.flatMap(m=>m.role==='assistant'?m.tool_calls?.map(c=>c.id)??[]:[]);
    assert.equal(new Set(ids).size,2);
    assert.deepEqual(projected.flatMap(m=>m.role==='tool'?[m.tool_call_id]:[]),ids);
  }
});

function historyFixture() {
  const f=fixture(),model={api:'openai-completions',provider:'ark',id:'test-model'};
  const adapt=f.series.bind(f.series.source(f.history)!,f.history);
  const parent=reply(call(),{...model,model:model.id,timestamp:440});
  const expanded=adapt(parent);
  const toolCalls=expanded.content.filter(c=>c.type==='toolCall');
  let before=example;
  const records=toolCalls.map(({id},i)=>{
    const after=before.replace(edits[i].oldText,edits[i].newText);
    const hash=sha(after);
    const details={tool:'edit',file:path,callId:id,status:'ok' as const,hash,applied:true,before,after,
      beforeHash:sha(before),afterHash:hash,afterIdentity:sha('identity'+i),operationId:'attempt'+i};
    f.series.finish(details);
    before=after;
    return {role:'toolResult' as const,toolName:'edit',toolCallId:id,isError:false,details,
      timestamp:450+i,content:[{type:'text' as const,text:JSON.stringify({status:'applied',path,sha256:hash})}]};
  });
  const history=[...f.history,expanded,...records] as AgentMessage[];
  return {series:f.series,history,model,parent,expanded,records};
}

test('provider copy restores one original proposal and every successful edit hash in order',()=>{
  const {series,history,model,parent,expanded,records}=historyFixture();
  const original=structuredClone(history);
  const projected=series.history.project(history,model);
  assert.equal(projected.length,4);
  const merged=projected[2],receipt=projected[3];
  assert(merged.role==='assistant'&&receipt.role==='toolResult'&&receipt.content[0].type==='text');
  assert.deepEqual(merged.content,parent.content);
  assert.equal(merged.usage,expanded.usage);
  assert.equal(receipt.toolCallId,'txn');
  assert.deepEqual(JSON.parse(receipt.content[0].text),{
    status:'applied',path,results:records.map(r=>({callId:r.toolCallId,sha256:r.details.hash}))
  });
  assert.equal(receipt.details,undefined);
  assert.deepEqual(history,original);
  assert.equal(series.history.project(projected,model),projected);
  assert.equal(new EditSeries(()=>1).history.project(history,model),history);
  for (const change of [{id:'other'},{provider:'other'},{api:'other'}])
    assert.equal(series.history.project(history,{...model,...change}),history);
});

test('history does not compress mixed, replayed, altered, partial or unverified series',()=>{
  const {series,history,model,expanded,records}=historyFixture();
  const [a,b]=records, start=history.slice(0,2);
  const keeps=(...items:unknown[])=>{
    const input=[...start,...items]as AgentMessage[];
    assert.equal(series.history.project(input,model),input);
  };
  keeps(expanded,a);keeps(expanded,b,a);keeps(expanded,a,b,b);
  keeps(expanded,a,{role:'user',content:'cancel'},b);
  keeps({...expanded,timestamp:120},a,b);
  keeps({...expanded,forestEditGroup:{id:'txn',count:1}},a,b);
  keeps({...expanded,content:[...expanded.content,call()]},a,b);
  keeps({...expanded,content:expanded.content.map(c=>c.type==='toolCall'?
    {...c,arguments:{...c.arguments,newText:'different'}}:c)},a,b);
  for(const patch of [{isError:true},{nestedCalls:[]},{usage:{}},{toolCallId:'wrong'},{toolName:'write'},
       {content:[]},{content:[...a.content,...b.content]},
       {content:[{type:'text',text:a.content[0].text+' '}]}]) keeps(expanded,{...a,...patch},b);
  for(const d of [{status:'rejected'},{status:'unknown'},{status:'superseded'},{applied:false},
      {callId:'other'},{file:'other'},{hash:sha('wrong')},{beforeHash:sha('wrong')},{afterHash:sha('wrong')},
      {afterIdentity:sha('wrong')},{replayed:true},{priorWorkspace:true},{observation:{}},{operationId:'other'}])
    keeps(expanded,a,{...b,details:{...b.details,...d}});
});

test('a singleton is a normal edit, no fresh read can authorize an array of two',()=>{
  const {series,history}=fixture();
  const adapt=series.bind(undefined,history);
  const single=reply(call({path,edits:[edits[0]]}));
  assert.deepEqual(adapt(single).content,reply(call({path,...edits[0]})).content);
  const direct=reply(call({path,...edits[0]}));
  assert.equal(adapt(direct),direct);
  const more=reply(call());
  assert.equal(adapt(more),more);
  const wrong=reply(call({path,edits:[edits[0]],project:'previous'}));
  assert.equal(adapt(wrong),wrong);
  const malformed=reply(call({path,edits:[{...edits[0],surprise:true}]}));
  assert.equal(adapt(malformed),malformed);
});
