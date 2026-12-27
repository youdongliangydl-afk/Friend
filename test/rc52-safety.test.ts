import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import { RunnerEffects } from '../src/pi/runner-effects';
import type { Pending, Settings } from '../src/pi/shared';
import { effectSpec } from '../src/pi/tool-effect-contract';

// Real host, SQLite and approval claims, with a local transport instead of a worker.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'rc52-approval-')));
  const settings:Settings = {profiles:[],permission:'allPermissions',defaultMode:'steer',
    webProvider:'duckduckgo',webConfigured:false};
  const host = new PiHost(root,'',{get:()=>settings,web:()=>({provider:'duckduckgo'}),
    model:()=>{throw Error('disabled');}},()=>{});
  const owner = host.create({kind:'assistant'});
  const denied = new Set<string>();
  host.extension = {
    managed:() => true,
    authorize:s => !denied.has(s.id),
    toolAuthority:s => s.taskId ? {taskId:s.taskId,runId:s.id,delegationId:owner.id,authority:1} : undefined,
    reviewUsageBinding:s => ({owner:owner.id,role:'work',taskId:s.taskId,runId:s.id,delegationId:owner.id}),
  };
  const live = (host as unknown as {live:Map<string,unknown>}).live;
  const decisions = () => host.catalog.db.prepare('SELECT id,actor,approved FROM decisions').all().map(row=>({...row}));
  const view = () => host.view(owner.id).pending;
  t.after(async()=>{ live.clear(); await host.close(); rmSync(root,{recursive:true,force:true}); });
  function propose() {
    const workspace = join(root,randomUUID());
    mkdirSync(workspace);
    const path = join(workspace,'result.txt');
    writeFileSync(path,'before');
    const s = host.create({kind:'task',taskId:randomUUID(),workspace});
    s.piSessionId = randomUUID();
    s.status = 'running';
    const userRequestId=randomUUID(),callId=randomUUID();
    host.catalog.admit(s,{id:userRequestId,mode:'steer',text:'edit',attachments:[],status:'queued'});
    host.catalog.mark(userRequestId,s.id,'consumed');
    const runner = {userRequestId,revision:0,tools:['edit'],messages:[],pending:new Map<string,Pending>(),
      ready:true,questionTimers:new Map(),effects:undefined as RunnerEffects|undefined};
    live.set(s.id,runner);
    const effects = runner.effects = new RunnerEffects(host,s,runner,lstatSync(workspace,{bigint:true}));
    const reservation=effects.local({phase:'reserve',...effectSpec('edit',callId,
      {path:'result.txt',oldText:'before',newText:'after'})},0);
    assert.equal(reservation.kind,'reserved');
    const settled=host.confirm(s.id,{risk:'write',tool:'edit',target:path,callId,before:'before',
      after:'after',title:'修改 result.txt',detail:'-before +after'},new AbortController().signal)
      .then(value => value?'approved':'declined',error => error.status ?? error.message);
    const req=host.pending(s.id)[0];
    assert.ok(req&&view().some(row=>row.id===req.id));
    return {sid:s.id,workspace,path,id:req.id,settled,deny:()=>denied.add(s.id)};
  }
  return {owner,host,view,decisions,propose};
}

test('replacing a project withdraws the pending approval without any view or click', async t => {
  const f=fixture(t), a=f.propose(), b=f.propose();
  const moved=a.workspace+'-moved';
  renameSync(a.workspace,moved);
  mkdirSync(a.workspace);
  writeFileSync(a.path,'other');
  const timeout = new AbortController();
  const outcome=await Promise.race([a.settled,delay(2300,'still waiting',{signal:timeout.signal})])
    .finally(()=>timeout.abort());
  assert.equal(outcome,'superseded');
  assert.equal(f.host.pending(a.sid).length,0);
  assert.equal(f.host.catalog.get(a.sid).status,'running');
  assert.deepEqual(f.decisions(),[{id:a.id,actor:'superseded',approved:0}]);
  assert.equal(readFileSync(a.path,'utf8'),'other');
  assert.equal(readFileSync(join(moved,'result.txt'),'utf8'),'before');
  assert.throws(()=>f.host.answer(f.owner.id,a.id,true));
  assert.deepEqual(f.view().map(r=>r.id),[b.id]);
  f.host.answer(f.owner.id,b.id,false);
  assert.equal(await b.settled,'declined');
});

test('revocation hides an old card without a read causing execution, and an authority event ends only that wait',async t=>{
  const f=fixture(t), a=f.propose(), b=f.propose();
  a.deny();
  assert.deepEqual(f.view().map(r=>r.id),[b.id]);
  assert.equal(f.host.pending(a.sid).length,1);
  assert.deepEqual(f.decisions(),[]);
  f.host.refreshPersonalApprovals('unrelated');
  assert.equal(f.host.pending(a.sid).length,1);
  f.host.refreshPersonalApprovals(f.owner.id);
  f.host.refreshPersonalApprovals(f.owner.id);
  assert.equal(await a.settled,'superseded');
  assert.equal(f.host.pending(a.sid).length,0);
  assert.throws(()=>f.host.answer(f.owner.id,a.id,true));
  assert.deepEqual(f.decisions(),[{id:a.id,actor:'superseded',approved:0}]);
  assert.equal(readFileSync(a.path,'utf8'),'before');
  f.host.answer(f.owner.id,b.id,true);
  assert.equal(await b.settled,'approved');
});

test('restoring the original path after a failed visibility check does not revive its ticket', async t => {
  const f=fixture(t), a=f.propose();
  const moved=a.workspace+'-moved';
  renameSync(a.workspace,moved);
  assert.deepEqual(f.view(),[]);
  assert.deepEqual(f.decisions(),[]);
  assert.equal(f.host.pending(a.sid).length,1);
  renameSync(moved,a.workspace);
  assert.deepEqual(f.view(),[]);
  assert.throws(()=>f.host.answer(f.owner.id,a.id,true),/变化/);
  assert.equal(await a.settled,'superseded');
  assert.equal(readFileSync(a.path,'utf8'),'before');
  assert.deepEqual(f.decisions(),[{id:a.id,actor:'superseded',approved:0}]);
});

test('a permission update inside a transaction cannot start a second decision transaction', async t => {
  const f=fixture(t), a=f.propose();
  f.host.catalog.atomic(()=>{
    a.deny();
    f.host.refreshPersonalApprovals(f.owner.id);
    assert.deepEqual(f.decisions(),[]);
    assert.equal(f.host.pending(a.sid).length,1);
  });
  f.host.refreshPersonalApprovals(f.owner.id);
  assert.equal(await a.settled,'superseded');
  assert.deepEqual(f.decisions(),[{id:a.id,actor:'superseded',approved:0}]);
  assert.equal(f.host.pending(a.sid).length,0);
});
