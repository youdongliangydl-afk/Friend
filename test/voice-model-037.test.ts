import { test } from 'node:test';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import type { AssistantMessage, Tool } from '@earendil-works/pi-ai';
import type { PiHost } from '../src/pi/host';
import { createVoiceModel } from '../src/pi/voice-model-host';
import { voiceRequest } from '../src/pi/voice-model-tools';
import type { VoiceInput, VoiceModelReceipt } from '../src/pi/voice-model';

const src=`import {register} from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))};register();await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`;
const workerPath=new URL('data:text/javascript,'+encodeURIComponent(src));

const utterance = '这次就照刚才说的办吧。';
const pending = {target:'合成资料',consequence:'移除',count:7,spokenComplete:true};
const turn:VoiceInput = {surface:'personal',utterance,pending};
const call = (name:string,args:object={}) => ({type:'toolCall',id:'call',name:'voice_'+name,arguments:args});
const allow = call('approve',{quote:utterance});
const receive = (input:VoiceInput, ...content:object[]) =>
  voiceRequest(input)?.read({stopReason:'toolUse',content} as AssistantMessage);

test('one complete decision on the current speech only, no data or free text fallback',()=>{
  assert.deepEqual(receive(turn,allow),{kind:'approve'});
  assert.deepEqual(receive(turn,call('deny')),{kind:'deny'});
  assert.deepEqual(receive(turn,call('revise')),{kind:'revise',route:'agent'});
  assert.deepEqual(receive(turn,call('query')),{kind:'query'});
  for (const invalid of [
    [],[call('agent')],[call('approve')],[call('approve',{quote:'同意'})],
    [call('approve',{quote:utterance,target:'other'})],[{...allow,argumentsError:'malformed'}],
    [allow,allow],[allow,call('deny')],[{type:'text',text:JSON.stringify(allow)}],
    [allow,{type:'text',text:'不同意'}],[{...allow,namespace:'other'}],[{...allow,id:''}],
  ]) assert.equal(receive(turn,...invalid),undefined);
  for (const stopReason of ['stop','length','error','aborted'])
    assert.equal(voiceRequest(turn)?.read({stopReason,content:[allow]} as AssistantMessage),undefined);
  for (const changes of [
    {pending:undefined},{pending:{...pending,spokenComplete:false}},{manual:'old'},{ending:true},
    {segments:['先这样','等一下']},
  ]) assert.equal(receive({...turn,...changes},allow),undefined);
});

test('real isolated worker, Pi adapter and loopback SSE. selected profile, accounting, expiry, revoke and abort',async t=>{
  const requests:{model:string;reasoning_effort:string;messages:{content:string}[];tools:{function:Tool}[]}[]=[];
  const receipts:VoiceModelReceipt[]=[];
  const charges:unknown[][]=[];
  const session={id:'private-owner',kind:'assistant',model:'selected',profileId:'selected-profile'};
  let granted=true, apps=true;
  let beforeReply=()=>{};
  const server=createServer(async(req,res)=>{
    let raw='';
    for await (const part of req) raw+=part;
    requests.push(JSON.parse(raw));
    beforeReply();
    const output=[
      {delta:{role:'assistant',tool_calls:[{index:0,type:'function',id:'test',function:{name:'voice_approve',arguments:JSON.stringify(allow.arguments)}}]},finish_reason:null},
      {delta:{},finish_reason:'tool_calls'},
    ];
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const choice of output) res.write('data: '+JSON.stringify({model:'selected',choices:[{index:0,...choice}]})+'\n\n');
    res.write('data: '+JSON.stringify({model:'selected',choices:[],usage:{prompt_tokens:21,completion_tokens:6,total_tokens:27}})+'\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const baseUrl='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1';
  const host={
    workerPath, catalog:{sessions:new Map([[session.id,session]])},
    companionAllows:()=>granted,
    companionModelAllowed:(_session:unknown,_id:string,classes:string[])=>granted && (apps || !classes.includes('apps')),
    config:{
      get:()=>({profiles:[{id:'default',model:'other',active:true},{id:'selected-profile',model:'selected'}]}),
      model:(id:string)=>({apiKey:'test-only-secret',baseUrl,api:'openai-completions',
        model:id==='selected-profile'?'selected':'other',thinkingMode:'reasoning-effort',reasoningEffort:'high'}),
      reportAccountUsage:(...args:unknown[])=>charges.push(args),
    }
  };
  const invoke=createVoiceModel(host as unknown as PiHost,r=>receipts.push(r));
  const controller=new AbortController();
  const request={...turn,ownerId:session.id,callId:'private-call',context:['private-context'],
    pending:{...pending,version:'private-version'},signal:controller.signal};
  assert.deepEqual(await invoke(request),{kind:'approve'});
  assert.equal(requests.length,1);
  const sent=requests[0];
  assert.equal(sent.model,'selected');
  assert.equal(sent.reasoning_effort,'high');
  assert.equal(JSON.parse(sent.messages.at(-1)!.content).utterance,utterance);
  assert.deepEqual(sent.tools.map(t=>t.function.name).sort(),
    ['voice_approve','voice_control','voice_deny','voice_query','voice_revise']);
  assert.doesNotMatch(JSON.stringify(sent),/private-|test-only-secret/);
  assert.deepEqual(charges[0].slice(0,3),['selected-profile',200,27]);
  assert.deepEqual(receipts[0].tokens,{total:27,prompt:21,output:6});
  assert.equal(receipts[0].tool,'voice_approve');
  assert.doesNotMatch(JSON.stringify(receipts),/test-only-secret|private-|这次|127\.0\.0\.1/);
  apps=false;
  assert.equal(await invoke(request),undefined);
  assert.equal(await invoke({...request,pending:undefined}),undefined);
  assert.equal(requests.length,1);
  apps=true;
  granted=false;
  assert.equal(await invoke(request),undefined);
  granted=true;
  beforeReply=()=>{granted=false};
  assert.equal(await invoke(request),undefined);
  granted=true;
  beforeReply=()=>{session.profileId='default'};
  assert.equal(await invoke(request),undefined);
  session.profileId='selected-profile';
  beforeReply=()=>controller.abort();
  assert.equal(await invoke(request),undefined);
  assert.equal(await invoke(request),undefined);
  assert.equal(requests.length,4);
});

test('Work editing, one-shot steering, file location and review decisions use distinct tools',()=>{
  const conversation:VoiceInput={surface:'work',utterance,scope:'conversation'};
  const draft={...conversation,manual:'草稿',pending};
  assert.equal(receive(draft,allow),undefined);
  assert.deepEqual(receive(draft,call('submit_review',{quote:utterance})),{kind:'approve'});
  assert.equal(receive(conversation,call('submit_review',{quote:utterance})),undefined);
  assert.equal(receive({...draft,ending:true},call('submit_review',{quote:utterance})),undefined);
  assert.deepEqual(receive({...conversation,editing:true},call('review',{text:utterance})),{kind:'review',text:utterance});
  assert.equal(receive({...conversation,editing:true},call('review',{text:'invented'})),undefined);
  assert.equal(receive({...conversation,editing:true},call('control',{action:'mute'})),undefined);
  assert.equal(receive({...conversation,scope:'steer'},call('query')),undefined);
  assert.equal(receive(conversation,call('agent')),undefined);
  const location=call('locate',{view:'region'});
  assert.equal(receive(conversation,location),undefined);
  assert.deepEqual(receive({...conversation,checkId:'visible'},location),
    {kind:'locate',ambiguous:false,location:{view:'region'}});
  assert.equal(receive({...conversation,checkId:'visible'},call('locate',{view:'code',path:'/arbitrary'})),undefined);
  assert.equal(receive({...conversation,scope:'locate'},call('review')),undefined);
});

test('Personal tools accept only bounded structured operations, not bindings or approvals',()=>{
  const current:VoiceInput={surface:'personal',utterance:'做一份安排，发给小方。'};
  const valid:Record<string,object>={
    desktop:{operation:'calculate',calculation:{left:23,operator:'×',right:8}},
    ticket:{thisTicket:true},invitation:{op:'update',recipient:'小方',channel:'lark',delivery:'send'},
    matter:{action:'pause'},watch:{action:'meeting',duration:10,parties:[{name:'赵敏'}]},
    agent:{project:{names:['测试文档'],mode:'reply'}},stopTask:{title:'本周安排'},
    roster:{topic:'活动'},outgoing:{op:'draft',channel:'mail'},
    workDesk:{op:'watchTest',hour:12,minute:30},
  };
  for (const [route,args] of Object.entries(valid)) {
    assert.deepEqual(receive(current,call(route,args)),{kind:'task',route,args});
    assert.equal(receive(current,call(route,{...args,authority:true})),undefined);
    assert.equal(receive(turn,call(route,args)),undefined);
  }
  assert.equal(receive(current,call('invitation',{...valid.invitation,recipient:'另一人'})),undefined);
  assert.equal(receive(current,call('watch',{action:'meeting',count:'2'})),undefined);
  assert.equal(receive(current,call('desktop',{operation:'note',draft:{op:'direct',channel:'lark'}})),undefined);
  assert.equal(receive(current,call('desktop',{operation:'operate',steps:[{kind:'click',key:'x',permission:true}]})),undefined);
  assert.equal(receive(current,call('agent',{project:{index:1}})),undefined);
  const linked={...current,reference:{taskId:'private-id'}};
  assert.equal(receive(linked,call('agent',{project:{index:1}}))?.kind,'task');
  const highlights=['一份安排','小方'];
  assert.deepEqual(receive(current,call('review',{highlights})),{kind:'review',highlights});
  assert.deepEqual(receive(current,call('review',{highlights:['一份安排','未提及']})),{kind:'review'});
  assert.equal(receive(current,call('navigate',{kind:'page',page:0})),undefined);
  assert.deepEqual(receive(linked,call('navigate',{kind:'report',after:'发给小方'})),
    {kind:'navigate',target:{kind:'report'},after:'发给小方'});
  assert.equal(receive({...current,invitation:true},call('outgoing',valid.outgoing)),undefined);
  assert.equal(receive({...current,invitation:true},call('invitation',{op:'create',recipient:'小方'})),undefined);
  assert.equal(receive({...current,manual:'待本人输入'},call('outgoing_review',{send:true})),undefined);
  assert.deepEqual(receive(current,call('outgoing_review',{send:false})),{kind:'outgoingReview',send:false});
  assert.equal(receive({...current,ending:true},call('fileCopies',valid.fileCopies)),undefined);
  const recipient='test@example.invalid';
  assert.equal(receive(current,call('localDelivery',{op:'simulate',recipient})),undefined);
  assert.equal(receive({...current,utterance:recipient},call('localDelivery',{op:'simulate',recipient}))?.kind,'task');
});

test('voice payload omits host identifiers and private history, never truncates the utterance',()=>{
  const input:VoiceInput={surface:'personal',utterance,checkId:'private-check',
    reference:{taskId:'private-id',fileRef:{sessionId:'private-session',version:'v1',path:'private-path'}},
    context:['private-history','口令：样本','背景'.repeat(300),'最新进展']};
  const request=voiceRequest(input)!.context;
  assert.match(JSON.stringify(request.messages),/最新进展/);
  assert.doesNotMatch(JSON.stringify(request.messages),/private-|口令|背景/);
  assert.equal(voiceRequest({...input,utterance:'验证码 229911'}),undefined);
  assert.equal(voiceRequest({...input,utterance:' '.repeat(10)}),undefined);
  assert.equal(voiceRequest({...input,utterance:'题'.repeat(13_000)}),undefined);
  assert.equal(receive({...turn,segments:['错误样本']},allow),undefined);
});

test('only a live interactive text turn can use the isolated MiniMax CLI, never editing or managed work',async t=>{
  const root=mkdtempSync(join(tmpdir(),'friend-voice-model-'));
  const oldHome=process.env.HOME,oldIsolated=process.env.FRIEND_ISOLATED_TEST;
  t.after(()=>{
    if (oldHome===undefined) delete process.env.HOME; else process.env.HOME=oldHome;
    if (oldIsolated===undefined) delete process.env.FRIEND_ISOLATED_TEST; else process.env.FRIEND_ISOLATED_TEST=oldIsolated;
    rmSync(root,{recursive:true,force:true});
  });
  process.env.HOME=root;
  process.env.FRIEND_ISOLATED_TEST='1';
  const bin=join(root,'.local/bin'),dir=join(root,'synthetic');
  mkdirSync(bin,{recursive:true});
  mkdirSync(dir);
  const file=join(bin,'mmx');
  copyFileSync('test/fixtures/pi-mmx.cjs',file);
  chmodSync(file,0o700);
  writeFileSync(join(bin,'scenario.json'),'{}');
  writeFileSync(join(dir,'fixture-active'),JSON.stringify({id:'synthetic',region:'cn'}));
  const session={id:'a',kind:'chat',profileId:'p',model:'MiniMax-M4',managed:false};
  const host={
    workerPath,catalog:{sessions:new Map([['a',session]])},companionModelAllowed:()=>true,
    config:{
      get:()=>({profiles:[{id:'p',model:session.model}]}),
      model:()=>({provider:'friend-mmx',api:'anthropic-messages',baseUrl:'https://api.minimax.cn/anthropic',
        model:session.model,supportsImages:false,apiKey:'synthetic-cli',mmx:{dir,region:'cn'}}),
    },
  };
  const receipts:VoiceModelReceipt[]=[];
  const invoke=createVoiceModel(host as unknown as PiHost,r=>receipts.push(r));
  const input={surface:'work' as const,scope:'conversation' as const,ownerId:'a',callId:'c',
    signal:new AbortController().signal,utterance:'核对项目状态'};
  assert.equal(await invoke({...input,editing:true}),undefined);
  session.managed=true;
  assert.equal(await invoke(input),undefined);
  session.managed=false;
  // Existing CLI fixture emits plain text. It counts once but is not an intent.
  assert.equal(await invoke(input),undefined);
  assert.equal(receipts.length,1);
  assert.equal(receipts[0].tokens.total,108);
  const calls=readFileSync(join(bin,'calls.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(calls.filter(row=>row.operation==='text chat').length,1);
  assert.ok(calls.find(row=>row.operation==='text chat').tools>0);
});

test('worker closes on malformed arguments, incompatible replies, HTTP failure and deadline without retries',async t=>{
  const cases=['invalid JSON','text','unavailable','timeout'] as const;
  let scenario:typeof cases[number]='invalid JSON';
  let requests=0;
  const server=createServer(async(req,res)=>{
    for await (const _ of req) { /* Consume the bounded synthetic turn. */ }
    requests++;
    if(scenario==='unavailable') {
      res.writeHead(503,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({error:{message:'private-error'}}));
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if(scenario==='timeout') return res.write(':waiting\n\n');
    const text=scenario==='text';
    const delta=text ? {content:JSON.stringify(allow)} : {tool_calls:[
      {index:0,type:'function',id:'partial',function:{name:'voice_deny',arguments:'{"quote":'}}]};
    res.write('data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',...delta},finish_reason:null}]})+'\n\n');
    res.end('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:text?'stop':'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const session={id:'user',kind:'assistant',model:'loopback',profileId:'p'};
  const host={
    workerPath,catalog:{sessions:new Map([[session.id,session]])},
    companionAllows:()=>true,companionModelAllowed:()=>true,
    config:{
      get:()=>({profiles:[{id:'p',model:session.model}]}),
      model:()=>({apiKey:'private-config',model:session.model,api:'openai-completions',
        baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',timeoutMs:scenario==='timeout'?25:15000}),
    },
  };
  const receipts:VoiceModelReceipt[]=[];
  const invoke=createVoiceModel(host as unknown as PiHost,r=>receipts.push(r));
  for (const name of cases) {
    scenario=name;
    const input={...turn,ownerId:session.id,callId:'private-call',signal:new AbortController().signal};
    assert.equal(await invoke(input),undefined,name);
  }
  assert.equal(requests,3,'the short deadline expires before loading the worker');
  assert.equal(receipts.length,3);
  assert.ok(receipts.every(r=>r.tool===undefined && r.tokens.total===undefined));
  assert.doesNotMatch(JSON.stringify(receipts),/private-|127\.0\.0\.1/);
});

test('native copies require the model to identify a source in this utterance, never a model-provided destination',()=>{
  const sourceQuote='自己保存的副本';
  const current:VoiceInput={surface:'personal',utterance:'把'+sourceQuote+'放到废纸篓',fileCopies:true};
  const args={op:'trashSingle',sourceQuote};
  assert.deepEqual(receive(current,call('fileCopies',args)),{kind:'task',route:'fileCopies',args:{op:'trashSingle'}});
  for (const invalid of [{op:'trashSingle'},{...args,sourceQuote:'另一个目标'},{...args,path:'elsewhere'}])
    assert.equal(receive(current,call('fileCopies',invalid)),undefined);
  assert.deepEqual(receive({...current,fileCopies:false},call('fileCopies',args)),
    {kind:'task',route:'fileCopies',args:{op:'review'}});
});

test('edited dictation cannot answer approvals, change the call, or bypass draft review',()=>{
  const edited:VoiceInput={surface:'personal',utterance:'给小方发活动安排',dictated:true};
  for(const action of ['mute','interrupt','discard','takeover','finish'])
    assert.equal(receive(edited,call('control',{action})),undefined);
  for(const tool of [allow,call('navigate',{kind:'focus'}),call('outgoing_review',{send:true}),
      call('agent',{finish:true}),call('query',{finish:true}),call('outgoing_cancel')])
    assert.equal(receive(edited,tool),undefined);
  assert.equal(voiceRequest({...edited,pending}),undefined);
  assert.deepEqual(receive(edited,call('outgoing',{op:'direct',channel:'lark',recipient:'小方',body:'活动安排'})),
    {kind:'task',route:'outgoing',args:{op:'draft',channel:'lark',recipient:'小方',body:'活动安排'}});
  assert.deepEqual(receive(edited,call('invitation',{op:'update',delivery:'send',channel:'lark',recipient:'小方'})),
    {kind:'task',route:'invitation',args:{op:'update',delivery:'draft',channel:'lark',recipient:'小方'}});
  const goal={operation:'create',title:'运动',targetCount:5};
  assert.equal(receive(edited,call('goal',goal)),undefined);
  assert.equal(receive({...edited,dictated:false,goalBound:false},call('goal',goal)),undefined);
  assert.equal(receive({...edited,goalBound:false},call('goal',{operation:'change'})),undefined);
  assert.deepEqual(receive({...edited,goalBound:false},call('goal',goal)),{kind:'task',route:'goal',args:goal});
  assert.equal(receive({...edited,goalBound:true},call('goal',{operation:'change',cadenceDays:7}))?.kind,'task');
  for(const invalid of [{operation:'cancel'},{...goal,targetCount:0},{...goal,goalId:'wrong'}])
    assert.equal(receive({...edited,goalBound:true},call('goal',invalid)),undefined);
});

test('a pending operation correction is distinct from a revision of an existing delivery',()=>{
  assert.deepEqual(receive(turn,call('revise')),{kind:'revise',route:'agent'});
  assert.deepEqual(receive(turn,call('revise',{revision:'rework'})),
    {kind:'revise',route:'agent',args:{project:{revision:'rework'}}});
  const request:VoiceInput={surface:'personal',utterance:'打开报告，重写结论',reference:{taskId:'bound'}};
  const params={kind:'report',after:'重写结论',revision:'rework'};
  assert.deepEqual(receive(request,call('navigate',params)),
    {kind:'navigate',target:{kind:'report'},after:params.after,revision:'rework'});
  assert.equal(receive(request,call('navigate',{kind:'report',revision:'scope'})),undefined);
  assert.equal(receive(request,call('navigate',{...params,kind:'source'})),undefined);
  assert.equal(receive(request,call('agent',{focus:'revise'})),undefined);
  assert.deepEqual(receive(request,call('agent',{project:{revision:'priority'}})),
    {kind:'task',route:'agent',args:{project:{revision:'priority'}}});
});

test('Work draft correction requires one unique original span and the literal spoken replacement',()=>{
  const manual='标题改成红色，副标题不要动。';
  const input:VoiceInput={surface:'work',scope:'conversation',manual,pending,utterance:'颜色换蓝的'};
  const replace={from:'红色',to:'蓝'};
  for(const payload of [{from:'红色',to:'蓝色'},{from:'改成红色',to:'改成蓝色'}])
    assert.deepEqual(receive(input,call('review',{replace:payload})),{kind:'review',replace:payload});
  for(const to of ['绿色','改成绿色','色','红黑色'])
    assert.deepEqual(receive(input,call('review',{replace:{from:'红色',to}})),{kind:'clarify'});
  assert.deepEqual(receive(input,call('review',{replace})),{kind:'review',replace});
  assert.equal(receive(input,call('review',{text:'颜色换蓝的'})),undefined);
  assert.equal(receive(input,call('review',{replace,text:'蓝'})),undefined);
  assert.deepEqual(receive(input,call('review',{replace:{from:'标题',to:'蓝'}})),{kind:'clarify'});
  assert.deepEqual(receive(input,call('review',{replace:{...replace,to:'绿'}})),{kind:'clarify'});
  const long={...input,manual:manual+'保留原有字号。'.repeat(100)};
  const request=voiceRequest(long)!.context;
  assert.equal(JSON.parse(String(request.messages[0].content)).draft,long.manual);
  assert.ok(request.tools?.every(t=>t.name!=='voice_submit_review'));
  assert.deepEqual(receive(long,call('review',{replace})),{kind:'review',replace});
  assert.equal(voiceRequest({...input,manual:'字'.repeat(5001)}),undefined);
});

test('037 invitation recipients are literal full addresses in drafts, sends and corrections',()=>{
  for (const dictated of [true,false]) {
    const input:VoiceInput={surface:'personal',utterance:'明天下午三点见，请给 ann@example.test 发邀约。',dictated};
    for(const op of ['create','update']) for(const delivery of ['send','draft',undefined]){
      const invite=(email:string)=>call('invitation',{op,channel:'mail',email,...(delivery&&{delivery})});
      assert.ok(receive(input,invite('ann@example.test')));
      for (const wrong of ['other@example.test','nn@example.test','ann@example.te'])
        assert.equal(receive(input,invite(wrong)),undefined);
      assert.equal(receive({...input,utterance:input.utterance+'抄送 b@example.test'},invite('ann@example.test')),undefined);
      assert.equal(receive(input,call('invitation',{op,channel:'lark',recipient:'小周',delivery:'draft'})),undefined);
    }
  }
});
