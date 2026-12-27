import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MatterReplies } from '../src/pi/matter-replies';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';

const choice='请使用原目录的那份。';
const first='资料放好了，请继续。';
function scenario(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'friend-rc52-clarify-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let replies=new MatterReplies();
  const service=new PersonalDecisionService(()=>true);
  const resolved:string[]=[];
  const file='data.csv';
  function register(matterId:string, ownerId='owner') {
    const folder=join(root,ownerId+'-'+matterId);
    mkdirSync(join(folder,'archive'),{recursive:true});
    const path=join(folder,file);
    const copy=join(folder,'archive',file);
    writeFileSync(path,'one');
    writeFileSync(copy,'two');
    let revision=1,valid=true;
    const ticket=service.publish({
      ownerId,matterId,key:matterId,title:'相同名称',detail:'',chatReply:'files',
      choices:[{id:'ready',label:'继续'}],binding:()=>String(revision),current:()=>valid,
      impact:()=>({kind:'missing',paths:[file],inputProject:folder,blockedSteps:[]}),
      resolve:()=>{resolved.push(ownerId+'-'+matterId);},
    })!;
    return {ticket,path,copy,revoke:()=>{valid=false;},rotate:()=>revision++};
  }
  function prepare(matterId:string|undefined,text:string, owner='owner') {
    const request=randomUUID();
    const turn=replies.prepare({type:'send',id:owner,text,matterId},request,
      service.pending(owner),()=>false,()=>'-',()=> '相同名称');
    turn?.bind();
    return {context:turn?.context,apply:()=>replies.apply(service,owner,request,text,'task_reply',{index:1,quote:text})};
  }
  const reply=(id:string,text:string, owner='owner')=>prepare(id,text,owner).apply();
  function replace(path:string) {renameSync(path,path+'.before');writeFileSync(path,'one');}
  return {register,prepare,reply,replace,resolved,restart:()=>{replies=new MatterReplies();}};
}

test('switching matters never loses the version needed to confirm a replaced original',async t=>{
  const f=scenario(t),a=f.register('A');
  f.register('B');
  assert.equal((await f.reply('A',first)).status,'pending');
  f.prepare('B','另聊一件事。');
  f.replace(a.path);
  const after=await f.reply('A',choice);
  assert.equal(after.status,'pending');
  assert.ok('changed' in after && after.changed);
  assert.deepEqual(f.resolved,[]);
  assert.equal((await f.reply('A',choice)).status,'resolved');
  assert.deepEqual(f.resolved,['owner-A']);
});

test('two open same-name choices never guess the latest or consume the other ticket',async t=>{
  const f=scenario(t);
  f.register('A');f.register('B');
  await f.reply('A',first);await f.reply('B',first);
  assert.equal(f.prepare(undefined,choice).context,undefined);
  assert.equal(f.prepare(undefined,'相同名称，使用原目录里的。').context,undefined);
  assert.equal((await f.reply('A',choice)).status,'resolved');
  assert.equal((await f.reply('B',choice)).status,'resolved');
  assert.deepEqual(f.resolved,['owner-A','owner-B']);
});

test('a different owner does not replace a live clarification or inherit any candidate',async t=>{
  const f=scenario(t);
  const a=f.register('A','one');f.register('A','two');
  await f.reply('A',first,'one');
  assert.equal(f.prepare(undefined,choice,'two').context,undefined);
  f.replace(a.path);
  assert.equal((await f.reply('A',choice,'one')).status,'pending');
  assert.deepEqual(f.resolved,[]);
});

for(const mode of ['expired','token','restart','backup'] as const) test('fresh evidence required after '+mode,async t=>{
  const f=scenario(t),a=f.register('A');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await f.reply('A',first);
  if(mode==='expired')now+=31*60_000;
  if(mode==='token')a.rotate();
  if(mode==='restart')f.restart();
  if(mode==='backup')f.replace(a.copy);
  const turn=f.prepare('A',choice);
  if(mode!=='backup')assert.equal(turn.context?.pendingDecisions[0].sameNameCandidates,undefined);
  assert.equal((await turn.apply()).status,'pending');
  assert.deepEqual(f.resolved,[]);
  await assert.rejects(turn.apply());
  assert.equal((await f.reply('A',choice)).status,'resolved');
  assert.deepEqual(f.resolved,['owner-A']);
});

test('a delayed selection cannot consume a newer clarification or a revoked decision',async t=>{
  const f=scenario(t),a=f.register('A');
  await f.reply('A',first);
  const old=f.prepare('A',choice);
  f.replace(a.path);
  assert.equal((await f.reply('A',choice)).status,'pending');
  await assert.rejects(old.apply());
  const latest=f.prepare('A',choice);
  a.revoke();
  await assert.rejects(latest.apply());
  assert.deepEqual(f.resolved,[]);
});

test('unambiguous original and an immediate answer to a single challenge remain usable',async t=>{
  const f=scenario(t),a=f.register('A');
  rmSync(a.copy);
  assert.equal((await f.reply('A',first)).status,'resolved');
  f.register('B');
  await f.reply('B',first);
  const next=f.prepare(undefined,choice);
  assert.equal(next.context?.pendingDecisions[0].matterId,'B');
  assert.equal((await next.apply()).status,'resolved');
});

test('a conversational question does not use up the pending choice or its proof',async t=>{
  const f=scenario(t);
  f.register('A');
  await f.reply('A',first);
  f.prepare(undefined,'可以先说一下各有什么区别吗？');
  const next=f.prepare(undefined,choice);
  assert.equal(next.context?.pendingDecisions[0].matterId,'A');
  assert.equal((await next.apply()).status,'resolved');
  assert.deepEqual(f.resolved,['owner-A']);
});

test('a withdrawn prompt never redirects a reply to another live same-name matter',async t=>{
  const f=scenario(t),a=f.register('A');
  f.register('B');
  await f.reply('A',first);
  a.revoke();
  assert.equal(f.prepare(undefined,'相同名称，使用原目录里的 data.csv。').context,undefined);
  assert.deepEqual(f.resolved,[]);
});

test('an expired confirmation cannot bypass a missing backup and a replaced original',async t=>{
  const f=scenario(t),a=f.register('A');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await f.reply('A',first);
  f.replace(a.path);rmSync(a.copy);
  now+=31*60_000;
  assert.equal((await f.reply('A',choice)).status,'pending');
  assert.deepEqual(f.resolved,[]);
  assert.equal((await f.reply('A',choice)).status,'resolved');
});
