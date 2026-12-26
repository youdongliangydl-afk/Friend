import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDeskService } from '../src/pi/local-desk-service';
import { LocalReviewStore } from '../src/pi/local-review-store';
import type { Message, Session, Task } from '../src/pi/shared';

const ws='/fixtures/friend-work';
const session=(id:string,extra:Partial<Session>={}):Session=>({id,kind:'chat',title:id,workspace:ws,created:8,updated:10,model:'fixture',permission:'ask',pinned:false,archived:false,status:'idle',temporary:false,...extra});
function setup(t:{after(fn:()=>void):void}) {
  const root=mkdtempSync(join(tmpdir(),'friend-local-desk-contract-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const task:Task={id:'t',currentRunId:'new-run',sessionId:'task-session',workspace:ws,status:'done',matterId:'m',delegationId:'d',topic:'验收',title:'已核报告',goal:'一份报告',summary:'',created:3,updated:10,takeover:false,pending:[],
    runs:[{id:'new-run',at:10,status:'done',summary:'',sessionId:'task-session'},{id:'old-run',at:4,status:'done',summary:'',sessionId:'task-session'}],files:[{path:'notes.md',runId:'new-run',sessionId:'task-session',at:9,version:'version-2',snapshotAvailable:true},{path:'notes.md',runId:'old-run',sessionId:'task-session',at:4,version:'version-1',snapshotAvailable:true}]};
  const state={assistantId:'owner',sessions:[session('owner',{kind:'assistant'}),session('current'),session('source',{title:'获准进度',status:'running'}),session('nested',{title:'私人记录',status:'waiting',workspace:ws+'/sub'}),session('task-session',{kind:'task',taskId:'t',managed:true})],tasks:[task]};
  const messages:Message[]=[{id:'version-2',role:'tool',tool:'write',file:'notes.md',after:'归档的第二版',applied:true,at:9,text:'收到'},{id:'version-1',role:'tool',tool:'write',file:'notes.md',after:'历史第一版',applied:true,at:4,text:'收到'}];
  let reads=0,changes=0,enabled=true;
  const make=()=>new LocalDeskService(new LocalReviewStore(root),{enabled:()=>enabled,snapshot:()=>state,messages:(source)=>{assert.equal(source,'task-session');reads++;return messages},changed:()=>{changes++;}});
  let service=make();const call=(op:Record<string,unknown>)=>service.handle({sessionId:'current',...(op.op!=='read'?{ownerId:'owner'}:{}),...op});
  const ownerCall=(op:Record<string,unknown>)=>service.handle({sessionId:'owner',...(op.op!=='read'?{ownerId:'owner'}:{}),...op});
  return{call,ownerCall,state,messages,observed:(owner:string,offset=0)=>service.observedStatuses(owner,offset),reads:()=>reads,changes:()=>changes,disable:()=>{enabled=false;},restart:()=>{service=make();}};
}

test('桌面可信边界仅返回获准状态；前端不能自选项目或替换旧 owner',t=>{
  const h=setup(t);assert.deepEqual(h.call({op:'read'}).rows.map(x=>x.id),['task-session']);
  assert.throws(()=>h.call({op:'project',enabled:true,workspace:'/'}),/无效/);
  assert.throws(()=>h.call({op:'project',enabled:true,ownerId:'old'}),/切换/);
  assert.throws(()=>h.call({op:'locate',sourceId:'source'}),/不可见/);
  const v=h.call({op:'project',enabled:true});assert.ok(v.rows.some(x=>x.id==='source'&&x.relation==='observed'&&x.files.length===0));assert.ok(!JSON.stringify(v).includes('私人记录'));
  assert.equal(h.reads(),0);assert.equal(h.changes(),1);
  h.disable();assert.deepEqual(h.call({op:'read'}).rows,[]);assert.throws(()=>h.call({op:'add',text:'越界'}),/已关闭/);
});
test('批准项目、绑定与勾选、重开、真实进展更新、撤权再授权不复活',t=>{
  const h=setup(t);h.call({op:'project',enabled:true});h.call({op:'bind',sourceId:'source',bound:true});
  const item=h.call({op:'add',text:'复核来源'}).items[0]!;h.call({op:'check',itemId:item.id,checked:true});h.restart();
  h.state.sessions.find(s=>s.id==='source')!.status='waiting';const v=h.call({op:'read'});assert.deepEqual(v.sources,['source']);assert.equal(v.rows.find(x=>x.id==='source')?.group,'attention');assert.deepEqual(v.items,[{id:item.id,text:'复核来源',checked:true}]);
  assert.deepEqual(h.call({op:'project',enabled:false}).sources,[]);assert.deepEqual(h.call({op:'project',enabled:true}).sources,[]);
  h.call({op:'bind',sourceId:'source',bound:true});const excl=h.call({op:'exclude',sessionId:'source',excluded:true});assert.deepEqual(excl.sources,[]);assert.ok(!excl.rows.some(x=>x.id==='source'));assert.equal(h.reads(),0);
});
test('只有显式打开时才读本轮文件回执；拒绝同名旧版、观察项和已撤权项',t=>{
  const h=setup(t);assert.equal(h.call({op:'read'}).rows[0]!.files[0]!.version,'version-2');assert.equal(h.reads(),0);
  assert.throws(()=>h.call({op:'openFile',sourceId:'task-session',version:'version-1'}),/不属于/);
  assert.deepEqual(h.call({op:'openFile',sourceId:'task-session',version:'version-2'}).preview,{path:'notes.md',version:'version-2',text:'归档的第二版',truncated:false});
  h.messages[0]!.priorWorkspace=true;assert.throws(()=>h.call({op:'openFile',sourceId:'task-session',version:'version-2'}),/快照不可用/);
  h.call({op:'exclude',sessionId:'task-session',excluded:true});assert.throws(()=>h.call({op:'openFile',sourceId:'task-session',version:'version-2'}),/不属于/);
  h.call({op:'project',enabled:true});assert.throws(()=>h.call({op:'openFile',sourceId:'source',version:'version-2'}),/不属于/);
  assert.equal(h.reads(),2);
});
test('主助理的只读查询与面板授权一致，不返回可寻址的执行入口或私有板记录',t=>{
  const h=setup(t);assert.deepEqual(h.observed('owner').sessions,[]);
  h.call({op:'add',text:'本机私人备忘，不给模型'});h.call({op:'project',enabled:true});
  const page=h.observed('owner');assert.equal(page.sessions.length,1);assert.equal(page.sessions[0]?.title,'获准进度');
  assert.deepEqual(Object.keys(page.sessions[0]!).sort(),['role','status','title','updated']);
  assert.ok(!JSON.stringify(page).includes('本机私人备忘'));assert.ok(!JSON.stringify(page).includes('私人记录'));assert.equal(h.reads(),0);
  h.call({op:'exclude',sessionId:'source',excluded:true});assert.deepEqual(h.observed('owner').sessions,[]);
  assert.throws(()=>h.observed('old-owner'),/切换/);assert.throws(()=>h.observed('owner',-1),/偏移/);
});

test('助理重置或无活动助理时，绝不把旧清单交给新 owner',t=>{
  const h=setup(t);h.call({op:'add',text:'仅旧助理'});h.state.assistantId='new-owner';h.state.sessions.push(session('new-owner',{kind:'assistant'}));
  assert.deepEqual(h.call({op:'read'}).items,[]);assert.throws(()=>h.call({op:'add',text:'不能串入'}),/切换/);
  h.state.assistantId='missing';const v=h.call({op:'read'});assert.equal(v.ownerId,null);assert.equal(v.items.length+v.rows.length+v.sources.length,0);
});

test('活动 owner 可直接使用周评审板，但禁止 project/exclude 作用在助理上',t=>{
  const h=setup(t);
  const read=h.ownerCall({op:'read'});
  assert.equal(read.ownerId,'owner');
  assert.deepEqual(read.rows.map(x=>x.id),['task-session']);
  assert.equal(read.canObserveProject,false);
  assert.equal(read.projectAllowed,false);
  assert.equal(read.sessionExcluded,false);
  assert.throws(()=>h.ownerCall({op:'project',enabled:true}),/不能在个人助理/);
  assert.throws(()=>h.ownerCall({op:'exclude',excluded:true}),/不能在个人助理/);
  assert.throws(()=>h.ownerCall({op:'add',text:'越界',ownerId:'old'}),/切换/);
  const added=h.ownerCall({op:'add',text:'本周复核'});
  assert.equal(added.items.length,1);
  const checked=h.ownerCall({op:'check',itemId:added.items[0]!.id,checked:true});
  assert.equal(checked.items[0]!.checked,true);
  h.ownerCall({op:'bind',sourceId:'task-session',bound:true});
  const opened=h.ownerCall({op:'openFile',sourceId:'task-session',version:'version-2'});
  assert.equal(opened.preview?.text,'归档的第二版');
  assert.equal(h.reads(),1);
  assert.equal(h.changes(),3);
  h.disable();
  assert.deepEqual(h.ownerCall({op:'read'}).rows,[]);
  assert.throws(()=>h.ownerCall({op:'add',text:'关闭后'}),/已关闭/);
});

test('非当前或已归档的助理不能使用辅助板，普通会话权限边界不变',t=>{
  const h=setup(t);
  h.state.sessions.push(session('old-owner',{kind:'assistant',archived:true}));
  assert.throws(()=>h.call({sessionId:'old-owner',op:'read'}),/请从当前有效/);
  assert.throws(()=>h.call({sessionId:'old-owner',op:'add',ownerId:'owner',text:'串入'}),/请从当前有效/);
  assert.throws(()=>h.call({sessionId:'source',op:'project',ownerId:'old',enabled:true}),/切换/);
  h.state.sessions.find(s=>s.id==='owner')!.archived=true;
  assert.throws(()=>h.ownerCall({op:'read'}),/请从当前有效/);
  assert.throws(()=>h.ownerCall({op:'add',text:'归档后'}),/请从当前有效/);
});
