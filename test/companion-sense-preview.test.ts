import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCompanionSense } from '../src/pi/companion-sense';
import { CompanionSensePreview } from '../src/pi/companion-sense-preview';
import type { CompanionCommand, SenseRule } from '../src/pi/companion-contract';
import { CompanionService } from '../src/pi/companion-service';
import { fixture } from './evolution-fixture';

const app = {name:'演练笔记',bundle:'org.example.Note'};
const window = {...app,pid:52,title:'合成文档',token:'1'.repeat(64)};
const text = '试验材料甲乙丙';
const jpeg = '/9j/2Q==';
const valid: SenseRule = {...app,level:'content',vision:true};
const list = {op:'sensePreview',action:'list'} as const;

async function prepare(t: TestContext) {
  const f = fixture(t);
  const owner=f.owner.id;
  const state = {
    locked:false, personal:false, protected:false, os:true, now:Date.now(),
    file:undefined as string|undefined, save:()=>{}, capture:()=>{}, calls:[] as string[],
  };
  const sense = createCompanionSense(async (action, args) => {
    state.calls.push(action);
    if(action==='companionSenseStatus')return {app:true,window:true,content:state.os,vision:state.os,locked:state.locked};
    if(action==='companionSenseWindows')return {windows:[window,{...window,bundle:'org.example.Deny'}]};
    assert.equal(action,'companionSenseCapture');
    assert.deepEqual(args.target,{pid:window.pid,bundle:window.bundle,token:window.token});
    state.capture();
    return {level:'content',context:{...app,title:window.title,text,jpeg},protected:state.protected};
  });
  const service=new CompanionService(f.host,f.manager,{
    owner:()=>owner,available:()=>true,locked:()=>state.locked,privateDesktop:()=>state.personal,busy:()=>false,
    openOverlay:async()=>{},shortcut(){},login:()=>false,tray:()=>false,afterClear(){},changed(){},urgent(){},
    pickScope:async()=>undefined,saveSense:async()=>{state.save();return state.file;},
  });
  Reflect.set(service,'preview',new CompanionSensePreview(sense,()=>state.now));
  t.after(async()=>{await service.close();});
  const run=(command: CompanionCommand)=>service.command({owner,command,revision:service.policy.revision(owner)});
  await run({op:'update',patch:{sensing:true,autoContext:false,apps:[valid]}});
  const prepareRead=async(format:'image'|'text'='text')=>{
    const {sensePreview}=await run(list);
    assert.ok(sensePreview);
    assert.equal(sensePreview.windows.length,1);
    assert.equal(sensePreview.windows[0].label,'演练笔记 · 合成文档');
    assert.doesNotMatch(JSON.stringify(sensePreview), /org.example|11111111|pid|试验材料/);
    return {op:'sensePreview',action:'read',token:sensePreview.token,id:sensePreview.windows[0].id,format} as const;
  };
  const inspect=async(format:'image'|'text'='text')=>{
    const read=await prepareRead(format);
    await assert.rejects(run({...read,id:'stale'}));
    const {sensePreview}=await run(read);
    assert.ok(sensePreview);
    assert.equal(sensePreview.image,format==='image'?'data:image/jpeg;base64,'+jpeg:undefined);
    assert.equal(sensePreview.text,format==='text'?text:undefined);
    assert.notEqual(sensePreview.token,read.token);
    await assert.rejects(run(read));
    await assert.rejects(run({op:'sensePreview',action:'save',token:read.token}));
    return {op:'sensePreview',action:'save',token:sensePreview.token} as const;
  };
  return {...f,service,state,run,prepareRead,inspect};
}

test('sense-retention · explicit save exports only the selected preview, never chat, history, disk or memory by default',async t=>{
  const {workspace,run,state,inspect,host,sent}=await prepare(t);
  for(const format of ['text','image'] as const){
    const before=readdirSync(workspace);
    const ticket=await inspect(format);
    const view=await run({op:'view'});
    assert.equal(view.sensePreview,undefined);
    assert.doesNotMatch(JSON.stringify(view), /试验材料|image\/jpeg|合成文档/);
    assert.doesNotMatch(JSON.stringify(host.textMemory.list()), /试验材料|image\/jpeg|合成文档/);
    assert.equal(sent.length,0);
    state.file=undefined;
    assert.ok((await run(ticket)).sensePreview);
    assert.deepEqual(readdirSync(workspace),before);
    state.file=join(workspace,format==='image'?'picture.jpg':'record.txt');
    assert.equal((await run(ticket)).sensePreview,undefined);
    assert.equal(statSync(state.file).mode&0o777,0o600);
    assert.deepEqual(readFileSync(state.file),format==='image'?Buffer.from(jpeg,'base64'):Buffer.from(text));
    await assert.rejects(run(ticket));
  }
});
test('sense-retention · never overwrite an existing file or write to the internal data folder or a symlink to it',async t=>{
  const {workspace,run,state,inspect,host}=await prepare(t);
  const ticket=await inspect();
  const existing=join(workspace,'existing.txt');
  writeFileSync(existing,'原文');
  symlinkSync(host.catalog.root,join(workspace,'data'));
  for (const path of [existing,join(host.catalog.root,'export.txt'),join(workspace,'data','export.txt'),join(workspace,'sample.sh')]){
    state.file=path;
    await assert.rejects(run(ticket));
  }
  assert.equal(readFileSync(existing,'utf8'),'原文');
  assert.equal(existsSync(join(host.catalog.root,'export.txt')),false);
});
test('sense-policy · permission downgrade, sensitive screen, manual close and timeout all invalidate access',async t=>{
  const {workspace,run,state,inspect,prepareRead,service,sent,host}=await prepare(t);
  const ticket=await inspect();
  await run({...ticket,action:'discard'});
  await assert.rejects(run(ticket));
  const expired=await inspect();
  state.now+=60_000;
  await assert.rejects(run(expired));
  const read=await prepareRead();
  state.protected=true;
  await assert.rejects(run(read));
  const latest=(await run({op:'view'})).sensingHistory?.[0];
  assert.equal(latest?.skipped,true);
  assert.equal(latest?.name,'敏感页面');
  state.protected=false;
  const owner=(await run({op:'view'})).owner;
  state.capture=()=>service.policy.update(owner,{sensing:false});
  await assert.rejects(run(read));
  assert.doesNotMatch(JSON.stringify((await run({op:'view'})).sensingHistory), /试验材料|image\/jpeg|合成文档/);
  assert.doesNotMatch(JSON.stringify(host.textMemory.list()), /试验材料|image\/jpeg|合成文档/);
  assert.equal(sent.length,0);
  assert.deepEqual(readdirSync(workspace),[]);
});
test('sense-policy · image grant and current OS access checked independently, including after the save dialog',async t=>{
  const {workspace,run,state,inspect,prepareRead}=await prepare(t);
  const save=await inspect('image');
  state.file=join(workspace,'export.jpg');
  state.save=()=>{state.os=false;};
  await assert.rejects(run(save));
  assert.equal(existsSync(state.file),false);
  await run({op:'update',patch:{apps:[{...valid,vision:false}]}});
  const request=await prepareRead('image');
  const n=state.calls.length;
  await assert.rejects(run(request));
  assert.equal(state.calls.length,n);
  await run({op:'update',patch:{suspended:true}});
  await assert.rejects(run(list));
  assert.equal(state.calls.length,n);
});
test('O07 · private step stops current and pending sensing, expired tickets remain invalid after recheck',async t=>{
  const {workspace,run,state,inspect,prepareRead,service}=await prepare(t);
  const save=await inspect();
  state.file=join(workspace,'export.txt');
  const interrupt=()=>{state.personal=true;service.suspendSensing();};
  state.save=interrupt;
  await assert.rejects(run(save));
  assert.equal(existsSync(state.file),false);
  const n=state.calls.length;
  await assert.rejects(run(list));
  assert.equal(state.calls.length,n);
  state.personal=false;
  await assert.rejects(run(save));
  const read=await prepareRead();
  const before=(await run({op:'view'})).sensingHistory;
  state.capture=()=>{interrupt();state.personal=false;};
  await assert.rejects(run(read));
  assert.deepEqual((await run({op:'view'})).sensingHistory,before);
  await assert.rejects(run(read));
  assert.deepEqual(readdirSync(workspace),[]);
});
