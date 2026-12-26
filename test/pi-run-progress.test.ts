import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PiCatalog } from '../src/pi/catalog';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { ReviewCheckpoints } from '../src/pi/review-checkpoints';
import { RunProgressStore, installRunProgress, runProgressTables, runProgressTriggers } from '../src/pi/run-progress-store';
import { parseRunProgress, type RunProgress } from '../src/pi/run-progress';
import { boardReducer, detailRequest, initialBoardState, parseDetail, type BoardDetail } from '../src/pi/renderer/personal-board-model';
import { BoardDetailView } from '../src/pi/renderer/personal-board-views';
import type { Assignment } from '../src/pi/manager';
import type { Settings, Task } from '../src/pi/shared';

const settings: Settings = {
  profiles:[], defaultMode:'steer', permission:'ask', webProvider:'duckduckgo', webConfigured:false,
};
const marker = 'PRIVATE_FILE_OR_QUESTION_CONTENT';

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(),'friend-run-progress-'));
  let catalog = new PiCatalog(folder);
  t.after(() => { catalog.close(); rmSync(folder,{recursive:true,force:true}); });
  if (!catalog.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_run_progress'").get())
    catalog.atomic(() => installRunProgress(catalog.db));
  const owner = catalog.create(settings,{kind:'assistant'}).id;
  const work = catalog.create(settings,{kind:'task',taskId:'T'});
  const sid = work.id;
  const task: Assignment = {
    id:'T', matterId:'M', delegationId:'D', sessionId:sid, status:'running', title:'核对文档', topic:'核对',
    authority:0, workspace:work.workspace, goal:'完成本次委托', summary:'处理中', revisions:0,
    created:100, updated:100, takeover:false, current:'R', files:[],
    runs:[{ id:'R',sessionId:sid,delegationId:'D',at:100,status:'running',summary:'执行中' }],
  };
  let store = new RunProgressStore(catalog.db,()=>task.updated);
  const read = () => store.read(task.id,task.current!,owner);
  const local = new LocalReviewStore(folder);
  const board = new PersonalBoardService(local,{
    enabled:()=>true,
    snapshot:()=>({
      assistantId:owner,sessions:catalog.list(),matters:[],
      tasks:[{...task,currentRunId:task.current,runProgress:read(),pending:[]} as Task],
    }),
    messages:()=>{throw Error('viewing progress must not read a transcript');},
  });
  const capture = (status: Task['status'] = task.status) => {
    task.status = status;
    task.runs[0].status = status;
    task.updated++;
    store.capture(task,owner);
  };
  const start = () => {
    capture();
    store.dispatched(task,owner);
  };
  const reopen = () => {
    catalog.close();
    catalog = new PiCatalog(folder);
    store = new RunProgressStore(catalog.db,()=>task.updated);
  };
  const child = (suffix='1') => {
    const db = catalog.db;
    const turn = 'turn-'+suffix, request='request-'+suffix;
    db.prepare("INSERT INTO commands VALUES(?,?,?,'consumed',NULL)").run(turn,sid,task.updated);
    db.prepare('INSERT INTO pi_child_receipts(owner,turn,child,request,scope) VALUES(?,?,?,?,?)')
      .run(sid,turn,'child-'+suffix,request,'scope');
    const reserve = () => db.prepare(`UPDATE pi_child_receipts SET status='idle',entry='original',delivery=?,
      channel='wait_agent',call_id='wait-call' WHERE request=?`).run('delivery-'+suffix,request);
    const receive = () => db.prepare('UPDATE pi_child_receipts SET parent_entry=? WHERE request=?')
      .run('entry-'+suffix,request);
    return { reserve,receive,request };
  };
  return { folder, owner, task, sid, board, read, start, capture, reopen, child, local,
    get db() { return catalog.db; }, get store() { return store; }, get catalog() { return catalog; } };
}

function render(data: BoardDetail) {
  const noOp = () => {};
  return renderToStaticMarkup(createElement(BoardDetailView,{
    status:'ready',refreshing:false,data,dropped:0,message:'',onBack:noOp,onOpenThread:noOp,
    onOpenFile:noOp,onCloseSnapshot:noOp,onRetry:noOp,
  }));
}

test('C07 committed checkpoints survive two reopens and only the original parent entry proves receipt', t => {
  const f = fixture(t);
  f.capture();
  assert.deepEqual(f.read()?.milestones.map(m => m.kind),['created']);
  f.store.dispatched(f.task,f.owner);
  f.store.dispatched(f.task,f.owner);
  const child = f.child();
  assert.ok(f.store.wait(f.sid,'waiting',0,1,'w'));
  assert.equal(f.store.wait(f.sid,'waiting',0,1,'w'),false);
  const prefix = f.read()!;
  assert.ok(f.store.wait(f.sid,'ready',1,1,'w'));
  child.reserve();
  assert.equal(f.read()?.milestones.at(-1)?.kind,'ready');
  child.receive();
  child.receive();
  f.capture('waiting');
  f.store.decision(f.task,f.owner,marker);
  f.store.decision(f.task,f.owner,marker);
  f.capture();
  f.capture('running');
  f.task.files.push({sessionId:f.sid,runId:'R',version:'v1',path:marker,at:107});
  f.capture();
  f.capture('review');
  f.task.personalReview = {
    taskId:'T', sessionId:f.sid, runId:'R', delegationId:'D', authority:0,
    matterId:'M', title:marker, summary:marker, files:f.task.files, readSources:[],
  };
  f.capture('done');
  f.capture('done');
  f.capture('failed');
  const final = f.read()!;
  assert.deepEqual(final.milestones.map(m => m.kind),[
    'created','dispatched','waiting','ready','received','attention','decision','resumed','generated','review','done',
  ]);
  assert.deepEqual(final.milestones.slice(0,prefix.seq),prefix.milestones);
  assert.deepEqual(final.milestones.map(row => row.seq),Array.from({length:final.seq},(_,i)=>i+1));
  for (const table of runProgressTables)
    assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT * FROM '+table).all()),new RegExp(marker));
  assert.equal(f.store.wait(f.sid,'waiting',0,1,'other'),false);
  for (let i=0;i<2;i++) {
    f.reopen();
    assert.deepEqual(f.read(),final);
  }
  console.info(JSON.stringify({reopens:2,ordered:final.milestones.map(m=>[m.seq,m.kind])}));
});

test('C07 nested assignment rollback, duplicate capture and read-only detail leave the ledger unchanged', t => {
  const f = fixture(t);
  for (const name of [...runProgressTables,...runProgressTriggers])
    assert.ok(f.db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(name));
  assert.throws(() => f.catalog.atomic(() => { f.start(); throw Error('rollback'); }),/rollback/);
  assert.equal(f.read(),undefined);
  f.start();
  f.capture();
  const state = f.read();
  const before = f.db.prepare('SELECT total_changes() AS n').get()!.n;
  f.db.exec('PRAGMA query_only=ON');
  for (let i=0;i<4;i++) {
    const detail = f.board.handle({ op:'detail', ownerId:f.owner, itemId:'M' });
    assert.deepEqual(detail.executions[0].runProgress,state);
    assert.deepEqual(f.read(),state);
  }
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get()!.n,before);
  f.db.exec('PRAGMA query_only=OFF');
});

test('C07 older waits, child receipts and file receipts cannot move into a replacement run', t => {
  const f = fixture(t);
  f.start();
  const old = structuredClone(f.task);
  const child = f.child();
  child.reserve();
  f.store.wait(f.sid,'waiting',0,2,'batch');
  f.store.wait(f.sid,'waiting',1,2,'batch');
  assert.equal(f.store.wait(f.sid,'waiting',0,2,'batch'),false);
  assert.equal(f.store.wait(f.sid,'ready',1,3,'batch'),false);
  f.task.current = 'R2';
  f.task.delegationId='D2';
  f.task.runs.unshift({id:'R2',sessionId:f.sid,delegationId:'D2',at:110,summary:'',status:'running'});
  f.task.files.push({sessionId:f.sid,runId:'R',version:'v-old',path:marker,at:102});
  f.start();
  child.receive();
  f.store.capture(old,f.owner);
  assert.equal(f.store.wait(f.sid,'ready',2,2,'batch'),false);
  assert.equal(f.store.wait(f.sid,'waiting',0,2,'batch'),false);
  assert.equal(f.store.read('T','R',f.owner),undefined);
  assert.deepEqual(f.read()?.milestones.map(m => m.kind),['created','dispatched']);
  assert.equal(f.read()?.runId,'R2');
  f.store.wait(f.sid,'waiting',0,2,'new');
  f.store.wait(f.sid,'timeout',0,2,'new');
  assert.equal(f.store.wait(f.sid,'ready',2,2,'new'),false);
  f.capture('stopped');
  assert.equal(f.read()?.milestones.at(-1)?.kind,'stopped');
});

test('C07 no fabricated history for a legacy terminal row or an unconfirmed successful outcome', t => {
  const f = fixture(t);
  f.capture('done');
  assert.equal(f.read(),undefined);
  f.capture('running');
  f.task.personalReview = {
    taskId:'T', sessionId:f.sid, runId:'incorrect', delegationId:'D', authority:0,
    matterId:'M', title:marker, summary:marker, files:[], readSources:[],
  };
  f.capture('done');
  assert.equal(f.read()?.milestones.at(-1)?.kind,'ended');
});

test('C07 manual continuation and checked batch are read from committed v2 review steps, not a verdict', t => {
  const f = fixture(t);
  f.start();
  f.capture('review');
  const reviews = new ReviewCheckpoints(f.db,()=>f.task.updated,'epoch');
  const binding = {owner:f.owner,sessionId:f.sid,taskId:'T',runId:'R',authority:0,
    delegationId:'D',scope:'scope',inputVersion:'original',total:20};
  const step = reviews.begin(binding,'wake','manual');
  reviews.claim(step.step_id,binding,'new','unique-request');
  const checking = reviews.find(step.step_id)!;
  assert.ok(reviews.checked(checking,'digest',20));
  assert.ok(reviews.checked(checking,'digest',20));
  reviews.retire(checking,'blocked','budget');
  assert.deepEqual(f.read()?.milestones.map(m => m.kind),['created','dispatched','review','recovering','checked','blocked']);
  assert.equal(f.read()?.milestones.at(-1)?.reason,'budget');
  const other = reviews.begin({...binding,authority:1},'wake-next','manual');
  reviews.claim(other.step_id,{...binding,authority:1},'new','request-2');
  assert.equal(f.read()?.milestones.length,6);
});

test('C07 snapshots and contiguous deltas merge idempotently without rendering paths or ids', t => {
  const f = fixture(t);
  f.start();
  const first = f.board.handle({op:'detail',ownerId:f.owner,itemId:'M'});
  const original = parseDetail(first)!.detail;
  const req = detailRequest(f.owner,'M',original)!;
  assert.deepEqual(req.progressAfter,[{taskId:'T',sessionId:f.sid,runId:'R',seq:2}]);
  const empty = f.board.handle(req);
  assert.deepEqual(empty.executions[0].runProgress,{runId:'R',seq:2,after:2,milestones:[]});
  f.store.wait(f.sid,'waiting',0,1,'wait-secret');
  f.store.wait(f.sid,'ready',1,1,'wait-secret');
  const delta = f.board.handle(req);
  assert.deepEqual(delta.executions[0].runProgress?.milestones.map(m=>m.seq),[3,4]);
  const merged = parseDetail(delta,original)!.detail;
  assert.deepEqual(merged.executions[0].runProgress,f.read());
  assert.deepEqual(parseDetail(delta,merged)!.detail.executions[0].runProgress,f.read());
  assert.deepEqual(parseDetail(first,merged)!.detail.executions[0].runProgress,f.read());
  assert.equal(parseDetail(delta)?.missingProgress,true);
  assert.equal(parseDetail(delta,{...original,executions:[{...original.executions[0],workToken:'other'}]})?.missingProgress,true);
  const markup=render(merged);
  assert.match(markup,/data-run-progress="4"/);
  assert.equal((markup.match(/data-run-seq=/g)??[]).length,4);
  assert.match(markup,/子任务结果已就绪/);
  assert.doesNotMatch(markup,new RegExp('wait-secret|'+f.sid+'|'+f.owner+'|已收到子任务结果|提交决定'));
  const other = {...req,progressAfter:[{...req.progressAfter![0],runId:'other'}]};
  assert.deepEqual(f.board.handle(other).executions[0].runProgress,f.read());
  for(const progressAfter of [[],[{...req.progressAfter![0],seq:-1}],Array(2).fill(req.progressAfter![0]),
    [{...req.progressAfter![0],private:marker}]]) {
    assert.throws(()=>f.board.handle({...req,progressAfter}),/无效/);
  }
});

test('C07 malformed history, ambiguous sequence and copied prefix cannot silently replace verified steps', () => {
  const previous: RunProgress = { runId:'one',seq:1,milestones:[{seq:1,kind:'created',at:1}] };
  for (const raw of [
    {...previous,seq:2}, {...previous,after:1,seq:2,runId:'another'},
    {...previous,milestones:[{seq:1,kind:'done',at:1}]},
    {...previous,milestones:[{seq:1,kind:'created',at:1,reason:marker}]},
    {...previous,milestones:[{seq:2,kind:'created',at:1}]},
    {...previous,milestones:[{seq:1,kind:'created',at:1,finished:9,total:2}]},
    {...previous,milestones:[{seq:1,kind:'created',at:1,version:-1}]},
  ]) assert.equal(parseRunProgress(raw,previous),undefined);
  const sensitive = {...previous,workspace:marker,milestones:[{...previous.milestones[0],token:marker}]};
  assert.deepEqual(parseRunProgress(sensitive),previous);
});

test('C07 exclusion, takeover, stale callbacks, wrong owners and deletion cannot restore private progress', t => {
  const f = fixture(t);
  f.start();
  const req = {op:'detail',ownerId:f.owner,itemId:'M'} as const;
  const initial = parseDetail(f.board.handle(req))!.detail;
  assert.equal(f.store.read('T','R','different'),undefined);
  assert.throws(()=>f.board.handle({...req,ownerId:'other'}),/切换/);
  f.local.exclude(f.owner,f.sid,true);
  assert.throws(()=>f.board.handle(detailRequest(f.owner,'M',initial)!),/找不到/);
  let state = boardReducer(initialBoardState(),{type:'detail:open',requestId:1,itemId:'M'});
  state = boardReducer(state,{type:'detail:ok',requestId:1,data:initial,dropped:0});
  state = boardReducer(state,{type:'detail:refresh',requestId:2});
  state = boardReducer(state,{type:'detail:fail',requestId:2,message:'removed'});
  state = boardReducer(state,{type:'detail:ok',requestId:1,data:initial,dropped:0});
  assert.equal(state.detail.data,undefined);
  f.task.takeover = true;
  f.capture();
  assert.equal(f.read(),undefined);
  f.task.takeover = false;
  f.capture();
  assert.equal(f.read(),undefined);
  f.catalog.forget(f.owner);
  for (const table of runProgressTables)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM '+table).get()?.n,0);
});

test('C07 same-run decisions and clock rollback do not reverse or collapse distinct confirmed steps', t => {
  const f = fixture(t);
  f.start();
  for (const question of ['first','second']) {
    f.capture('waiting');
    f.store.decision(f.task,f.owner,question);
    f.capture();
    f.capture('running');
  }
  f.task.updated=1;
  f.capture('stopped');
  const rows = f.read()!.milestones;
  assert.deepEqual(rows.map(r => r.kind),[
    'created','dispatched','attention','decision','resumed','attention','decision','resumed','stopped',
  ]);
  assert.equal(rows.at(-1)?.at,2);
  assert.equal(rows.at(-1)?.seq,9);
});

test('C07 a real pre-publication downgrade fences a saved positive verdict without another terminal write', t => {
  const f = fixture(t);
  f.start();
  f.capture('review');
  f.task.personalReview = {taskId:'T',sessionId:f.sid,runId:'R',matterId:'M',title:marker,
    delegationId:'D',authority:0,files:[],summary:marker,readSources:[]};
  f.capture('done');
  const saved = f.read()!;
  f.task.personalReview = {...f.task.personalReview,status:'failed',failureEvidence:'system'};
  f.capture('failed');
  f.capture('failed');
  const now = f.read()!;
  assert.deepEqual(now.milestones.slice(0,saved.seq),saved.milestones);
  assert.equal(now.seq,saved.seq+1);
  assert.equal(now.milestones.at(-1)?.kind,'withdrawn');
  assert.match(render(parseDetail(f.board.handle({op:'detail',ownerId:f.owner,itemId:'M'}))!.detail),/发布前复核未通过/);
});

test('C07 a newly delegated chat cannot inherit a detached assignment or accept late progress for it', t => {
  const f = fixture(t);
  f.start();
  const original = structuredClone(f.task);
  f.capture('cancelled');
  const work = f.catalog.get(f.sid);
  work.taskId = 'T2';
  f.catalog.save(work);
  f.task.id='T2';
  f.task.current='new-run';
  f.task.runs=[{id:'new-run',sessionId:f.sid,delegationId:'D',status:'running',at:5,summary:''}];
  f.capture('running');
  f.store.capture(original,f.owner);
  assert.deepEqual(f.read()?.milestones.map(m=>m.kind),['created']);
  assert.equal(f.store.read('T','R',f.owner),undefined);
});
