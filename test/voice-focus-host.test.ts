import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstatSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { PiHost } from '../src/pi/host';
import { readWorkVoiceReceipt, workVoiceBinding } from '../src/pi/work-voice-host';
import { WorkVoiceService } from '../src/pi/work-voice-service';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { WorkVoiceEvent } from '../src/pi/work-voice-contract';
import type { FromWorker, ToWorker } from '../src/pi/wire';
import type { Message, Pending, Settings } from '../src/pi/shared';

function setup(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'voice-host-')));
  const workspace=join(root,'synthetic-project');mkdirSync(workspace);
  const cfg:Settings={profiles:[],defaultMode:'steer',permission:'allPermissions',webProvider:'duckduckgo',webConfigured:false};
  const host=new PiHost(join(root,'profile'),'',{get:()=>cfg,model:()=>{throw Error('no model')},
    web:()=>({provider:'duckduckgo'})},()=>{});
  const session=host.create({kind:'chat',workspace,title:'Synthetic'});
  session.status='running';session.piSessionId=randomUUID();session.draft='private draft retained';
  const outgoing:ToWorker[]=[];
  session.file=join(root,'test_'+session.piSessionId+'.jsonl');
  writeFileSync(session.file,JSON.stringify({type:'session',id:session.piSessionId,cwd:workspace})+'\n');
  const original:string=randomUUID();
  const runner={inputWorkspace:lstatSync(workspace,{bigint:true}),userRequestId:original,tools:['read','write','edit','run_tests'],ready:true,revision:0,
    messages:[] as Message[],pending:new Map<string,Pending>(),questionTimers:new Map(),remotes:new Map(),callbacks:new Map(),
    child:{connected:true,send(event:ToWorker){outgoing.push(event)}}};
  const live=Reflect.get(host,'live') as Map<string,typeof runner>;
  live.set(session.id,runner);
  Reflect.set(host,'open',()=>runner);
  const receive=(e:FromWorker)=>Reflect.get(host,'receive').call(host,session,runner,e);
  t.after(async()=>{live.clear();await host.close();rmSync(root,{recursive:true,force:true});});
  const request=(tool:string)=>{
    const id=randomUUID();
    const risk=tool==='run_tests'?'execute':'write';
    receive({type:'request',request:{id,kind:'approval',tool,risk,title:'synthetic request',detail:'no live writes',
      revision:runner.revision,target:join(workspace,'synthetic.txt')}});
    return id;
  };
  return {host,session,runner,request,receive,outgoing,workspace};
}

test('W01 grants are bound to session, workspace identity, participation and permission epoch',t=>{
  const {host,session:s,workspace}=setup(t);
  const check=()=>workVoiceBinding(host,s.id,workspace);
  const old=check();assert.ok(old);
  s.effectEpoch=1;
  assert.notEqual(check()?.identity,old.identity);
  s.archived=true;assert.equal(check(),undefined);s.archived=false;
  host.extension.isDelegatedChild=()=>true;assert.equal(check(),undefined);host.extension.isDelegatedChild=()=>false;
  host.extension.managed=()=>true;assert.equal(check(),undefined);host.extension.managed=()=>false;
  assert.equal(workVoiceBinding(host,s.id,workspace+'-other'),undefined);
  const former=check();assert.ok(former);
  renameSync(workspace,workspace+'-previous');assert.equal(check(),undefined);mkdirSync(workspace);
  assert.notEqual(check()?.identity,former.identity);
});

test('W01–02 voice queries stay read-only, ordinary adjustments follow automatic permission, strict mode ignores previous trust',t=>{
  const {host,runner,session:s,request,outgoing}=setup(t);
  const answer=(id:string)=>outgoing.find(x=>x.type==='answer'&&x.id===id);
  const allow=Reflect.get(host,'sessionToolAllowlist') as Map<string,Set<string>>;
  allow.set(s.id,new Set(['write']));
  runner.userRequestId='work-voice-query-'+randomUUID();
  const forbidden=request('write');
  assert.equal(runner.pending.size,0);
  assert.equal((answer(forbidden) as {value:boolean}).value,false);
  runner.userRequestId='work-voice-'+randomUUID();
  for (const tool of ['write','edit','run_tests']) {
    const id=request(tool);
    assert.equal((answer(id) as {value:boolean}).value,true);
    assert.equal(runner.pending.size,0);
  }
  s.permission='ask';
  for(const name of ['write','edit','run_tests']){
    const rid=request(name);
    assert.equal(answer(rid),undefined);
    assert.ok(runner.pending.has(rid));
    assert.throws(()=>host.answer(s.id,rid,true,'policy'));
    assert.throws(()=>host.answer(s.id,rid,true,'user',true));
    host.answer(s.id,rid,false,'user');
    assert.equal((answer(rid) as {value:boolean}).value,false);
  }
  assert.equal(s.permission,'ask');
  s.permission='allPermissions';
  assert.deepEqual([...allow.get(s.id)!],['write']);
  runner.userRequestId=randomUUID();
  const normal=request('write');
  assert.equal((answer(normal) as {value:boolean}).value,true);
});

test('W02 real host queue retains prior draft and attachments. Only the exact committed receipt proves delivery',async t=>{
  const {host,runner,session:s,workspace,outgoing}=setup(t);
  const prior={id:randomUUID(),text:'older queued edit',attachments:['kept.txt'],mode:'followUp',status:'queued'} as const;
  host.catalog.admit(s,{...prior,attachments:[...prior.attachments]});
  const before=host.catalog.queue(s.id);
  const target={sessionId:s.id,workspace,callId:randomUUID()};
  const events:WorkVoiceEvent[]=[];
  let audio!:(event:ContinuousAudioEvent)=>void;
  let admissionFailure:unknown;
  const voice=new WorkVoiceService({
    interpret:async()=>({kind:'review'}),
    current:(id,where)=>workVoiceBinding(host,id,where),available:()=>true,emit:event=>events.push(event),
    device:cb=>{audio=cb;return {async start(){},close(){},async finish(){},speak(){},stopSpeaking(){},mute(){},async resume(){}}},
    send:(id,requestId,text)=>{try{host.send({id,requestId,type:'send',text,mode:'steer'})}catch(e){admissionFailure=e;throw e}},
    receipt:(id,request)=>readWorkVoiceReceipt(host,id,request),
  },5);
  await voice.command({op:'select',...target});
  await voice.command({op:'start',scope:'steer',...target});
  audio({type:'final',id:randomUUID(),text:'只调整标题大小。'});
  await new Promise(resolve=>setTimeout(resolve,25));
  const proposal=events.find(e=>e.type==='review');assert.ok(proposal);
  assert.deepEqual(host.catalog.queue(s.id),before);
  await voice.command({...target,op:'submit',turnId:proposal.turnId,text:'仅调整标题字号。'});
  assert.ifError(admissionFailure);
  const event=events.find(e=>e.type==='receipt');assert.ok(event);
  assert.equal(event.status,'queued');
  assert.equal(s.draft,'private draft retained');
  const queue=host.catalog.queue(s.id);
  assert.equal(queue.length,2);
  assert.deepEqual(queue[0],before[0]);assert.equal(queue[1].id,event.requestId);
  assert.equal(queue[1].mode,'steer');assert.deepEqual(queue[1].attachments,[]);
  assert.equal(outgoing.filter(cmd=>cmd.type==='send'&&cmd.id===event.requestId).length,1);
  const entry=randomUUID();
  host.catalog.mark(event.requestId,s.id,'consumed',entry);
  runner.messages.push({id:entry,entryId:entry,role:'user',at:1,text:queue[1].text},
    {id:randomUUID(),role:'assistant',at:2,text:'已核实，本次调整仍待处理。',finalAnswer:true});
  assert.deepEqual(readWorkVoiceReceipt(host,s.id,event.requestId),{status:'received',reply:'已核实，本次调整仍待处理。'});
  runner.messages.splice(1,0,{id:randomUUID(),role:'user',at:2,text:'different request'});
  assert.deepEqual(readWorkVoiceReceipt(host,s.id,event.requestId),{status:'received'});
  assert.deepEqual(readWorkVoiceReceipt(host,'another',event.requestId),{status:'unknown'});
  assert.deepEqual(host.catalog.queue(s.id),before);
  renameSync(s.file!,s.file!+'.retained');
  writeFileSync(s.file!,'{}');
  assert.deepEqual(readWorkVoiceReceipt(host,s.id,event.requestId),{status:'unknown'});
  voice.close();
});
