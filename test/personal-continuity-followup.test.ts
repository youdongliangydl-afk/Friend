import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceFiles } from '../src/tools/files';
import { PersonalContinuity, type PersonalContinuityView } from '../src/pi/personal-continuity';

const ctx = {ownerId:'owner',matterId:'matter',requestId:'request'};
const input = {
  title:'核对样本变化',taskId:'task',at:2000,expiresAt:3000,
  sources:[{label:'成本',path:'current.csv',previousPath:'before.csv',operation:'sum',
    column:'amount',basisColumns:['unit','window'],sampleColumn:'sample'}],
};
const before = 'sample,amount,unit,window\na,4.3,kg,7\na,1.1,kg,7\nb,2,kg,8\nd,1,kg,7\n';
const current = 'sample,amount,unit,window\na,6.5,kg,7\nb,3,kg,7\nc,3,kg,7\n';
const action = (plan: PersonalContinuityView,op:'revoke'|'confirm'|'dismiss') =>
  ({ownerId:ctx.ownerId,id:plan.id,token:plan.token,op});

function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(),'pi-followup-')));
  const root = join(parent,'project');
  mkdirSync(root);
  writeFileSync(join(root,'before.csv'), before);
  writeFileSync(join(root,'current.csv'),current);
  const local = {time:1000,allowed:true,workspace:root,authority:5};
  const name = join(parent,'plans.sqlite');
  let db = new DatabaseSync(name);
  const build = () => new PersonalContinuity(db,(owner,matter,task) =>
    owner === 'owner' && matter === 'matter' && task === 'task' && local.allowed
      ? {workspace:local.workspace,authority:local.authority} : undefined,()=>local.time);
  const s = build();
  const restart = () => {db.close();db=new DatabaseSync(name);return build();};
  const reads = t.mock.method(WorkspaceFiles.prototype,'readVersionedSnapshot');
  const readPaths = () => reads.mock.calls.map(call => call.arguments[0]);
  t.after(()=>{db.close();rmSync(parent,{recursive:true,force:true});});
  const approve = (raw: unknown = input) => {
    const plan = s.propose(ctx,raw);
    s.act(action(plan,'confirm'));
    return s.views('owner')[0];
  };
  return {s,approve,restart,readPaths,local,root,parent};
}

test('no background read is possible before a real decision or with a stale/foreign approval', t => {
  const {s,readPaths,local,restart} = fixture(t);
  const plan = s.propose(ctx,input);
  assert.equal(plan.status,'proposed');
  assert.deepEqual(plan,s.propose(ctx,input));
  assert.deepEqual(s.views('other'),[]);
  assert.equal(plan.project,'project');
  assert.match(plan.sources[0].basis,/unit、window/);
  assert.throws(()=>s.propose(ctx,{...input,at:2100}));
  assert.throws(()=>s.act({...action(plan,'confirm'),ownerId:'other'}));
  assert.throws(()=>s.act({...action(plan,'confirm'),token:'wrong'}));
  assert.throws(()=>s.act({...action(plan,'confirm'),allowed:true} as ReturnType<typeof action>));
  assert.throws(()=>s.act(action(plan,'revoke')));
  assert.deepEqual(s.tick('owner'),[]);
  local.time=2000;
  assert.equal(restart().tick('owner')[0].status,'expired');
  assert.deepEqual(readPaths(),[]);
});

test('dismissal is final. Authorized baseline only, then revoke prevents the scheduled read even after restart',t => {
  const {s,readPaths,local,restart} = fixture(t);
  const no = s.propose(ctx,input);
  s.act(action(no,'dismiss'));
  assert.throws(()=>s.act(action(no,'confirm')));
  assert.deepEqual(readPaths(),[]);
  const yes = s.propose({...ctx,requestId:'second'},input);
  s.act(action(yes,'confirm'));
  assert.throws(()=>s.act(action(yes,'confirm')));
  const active = s.views('owner')[0];
  assert.equal(active.status,'scheduled');
  assert.notEqual(active.token,yes.token);
  assert.deepEqual(readPaths(),['before.csv']);
  s.act(action(active,'revoke'));
  assert.throws(()=>s.act(action(active,'confirm')));
  local.time=2001;
  const restarted=restart();
  assert.deepEqual(restarted.tick('owner'),[]);
  assert.deepEqual(restarted.views('owner').map(plan=>plan.status),['revoked','dismissed']);
  assert.deepEqual(readPaths(),['before.csv']);
});

test('once only after restart. Compare matching samples, separate new data, leave gaps and incompatible periods unestimated',t => {
  const {s,approve,restart,readPaths,local,root} = fixture(t);
  approve();
  assert.deepEqual(s.tick('owner'),[]);
  assert.deepEqual(readPaths(),['before.csv']);
  writeFileSync(join(root,'before.csv'),'baseline changed after authorization');
  local.time=2000;
  const resumed=restart();
  const [result] = resumed.tick('owner');
  assert.equal(result.status,'completed');
  assert.deepEqual(result.comparisons.map(c => c.status),['comparable','incomparable','new','missing']);
  assert.deepEqual(result.comparisons.map(c => c.delta),[1.1,undefined,undefined,undefined]);
  assert.equal(result.comparisons[0].previous,5.4);
  assert.equal(result.comparisons[2].current,3);
  assert.equal(result.comparisons[3].current,undefined);
  assert.doesNotMatch(result.comparisons[1].detail,/[%％]/);
  assert.deepEqual(resumed.tick('owner'),[]);
  const closed=restart();
  assert.deepEqual(closed.tick('owner'),[]);
  assert.deepEqual(closed.views('owner'),[result]);
  assert.deepEqual(readPaths(),['before.csv','current.csv']);
  assert.equal(readFileSync(join(root,'current.csv'),'utf8'),current);
  assert.equal(JSON.stringify(result).includes(root),false);
});

for (const change of ['permission','authority','workspace','replaced','expired','scope'] as const) {
  test('scheduled read stays stopped after ' + change + ', including revocation followed by regrant',t => {
    const {s,approve,restart,local,root,parent,readPaths} = fixture(t);
    approve();
    local.time=2000;
    if (change==='permission') local.allowed=false;
    if (change==='authority') local.authority++;
    if (change==='workspace') local.workspace=parent;
    if (change==='replaced') {
      renameSync(root,join(parent,'old'));
      mkdirSync(root);
      writeFileSync(join(root,'current.csv'),current);
    }
    if (change==='expired') local.time=3000;
    if (change==='scope') s.revise({...ctx,order:2,requestId:'narrow'},{kind:'scope',taskIds:['kept']},[{taskId:'task'},{taskId:'kept'}]);
    s.refresh('owner');
    local.allowed=true;
    local.authority=5;
    local.workspace=root;
    local.time=2000;
    const restored=restart();
    assert.deepEqual(restored.tick('owner'),[]);
    assert.equal(restored.views('owner').some(p=>p.status==='scheduled'),false);
    assert.deepEqual(readPaths(),['before.csv']);
  });
}

test('an unscoped file, credential, absolute path, wildcard, arbitrary operation or schedule is not a proposal',t => {
  const {s,readPaths,local} = fixture(t);
  for (const path of ['/source.csv','../source.csv','data\\bad.csv','.folder/rows.csv','secret.json','token.json',
    'foo/.git/config.csv','folder//file.csv','dir/*.csv','data.xlsx','https://e.invalid/source.csv','file.csv\n']) {
    assert.throws(()=>s.propose(ctx,{...input,sources:[{...input.sources[0],path}]}));
  }
  for (const invalid of [
    {...input,at:1},{...input,expiresAt:input.at},{...input,at:1.2},{...input,authorized:true},
    {...input,sources:[]},{...input,sources:[{...input.sources[0],operation:'send'}]},
    {...input,sources:[{...input.sources[0],basisColumns:['amount']}]},
    {...input,taskId:'other'},{...input,schedule:{kind:'weekly'}},
  ]) assert.throws(()=>s.propose(ctx,invalid));
  local.allowed=false;
  assert.throws(()=>s.propose(ctx,input));
  assert.deepEqual(readPaths(),[]);
  assert.deepEqual(s.views('owner'),[]);
});

test('a substituted link or absent source remains a gap. No basename lookup and no fallback to the prior data',t => {
  const {s,approve,local,parent,root} = fixture(t);
  const other = join(parent,'outside.csv');
  writeFileSync(other,current);
  symlinkSync(other,join(root,'symlink.csv'));
  linkSync(other,join(root,'hardlink.csv'));
  mkdirSync(join(root,'different'));
  writeFileSync(join(root,'different','not-there.csv'),current);
  approve({...input,sources:['symlink.csv','hardlink.csv','not-there.csv'].map(path => ({...input.sources[0],path,label:path}))});
  local.time=2001;
  const [result]=s.tick('owner');
  assert.deepEqual(result.comparisons.map(c=>c.status),['missing','missing','missing']);
  assert.equal(result.comparisons.some(c=>c.current !== undefined || c.previous !== undefined),false);
  assert.equal(readFileSync(other,'utf8'),current);
});

test('same-name refresh is read at trigger time. Repeated byte-for-byte baseline does not prove a new period',t => {
  const {s,approve,root,local,readPaths}=fixture(t);
  const baseline = join(root,'before.csv');
  approve({...input,sources:[{...input.sources[0],path:'before.csv'}, {label:'不变',path:'current.csv',previousPath:'current.csv',operation:'count'}]});
  writeFileSync(baseline,current);
  local.time=2500;
  const [result]=s.tick('owner');
  assert.equal(result.comparisons[0].delta,1.1);
  assert.equal(result.comparisons.at(-1)?.status,'unchanged');
  assert.equal(result.comparisons.at(-1)?.current,undefined);
  assert.deepEqual(readPaths(),['before.csv','current.csv','before.csv','current.csv']);
});

test('reuses one bounded snapshot per file. No delta for missing or mixed bases, missing baselines, or invalid numeric rows',t => {
  const {s,approve,root,local,readPaths}=fixture(t);
  writeFileSync(join(root,'week.json'),JSON.stringify([{item:'x',unit:'m',value:'broken'},{item:'x',unit:'m',value:'1'},{item:'y',unit:'m',value:'2'}]));
  writeFileSync(join(root,'last.tsv'),'item\tunit\tvalue\nx\tm\t1\nz\tmm\t2\n');
  const pair = {path:'week.json',previousPath:'last.tsv',operation:'distinct',column:'item'};
  approve({...input,sources:[
    {...pair,label:'混合口径',basisColumns:['unit']}, {...pair,label:'无口径'},
    {...pair,label:'原表缺失',previousPath:'absent.csv',basisColumns:['unit']},
    {...pair,label:'无效数字',operation:'sum',column:'value',basisColumns:['unit']},
    {label:'新资料',path:'week.json',operation:'count'},
  ]});
  local.time=2012;
  const [result] = s.tick('owner');
  assert.deepEqual(result.comparisons.map(c=>c.status),['incomparable','incomparable','incomparable','missing','new']);
  assert.equal(result.comparisons[0].current,2);
  assert.equal(result.comparisons[4].current,3);
  assert.equal(result.comparisons.some(c=>c.delta!==undefined),false);
  assert.deepEqual(readPaths(),['last.tsv','absent.csv','week.json']);
});

test('a second owner cannot approve and permission loss immediately before confirmation is permanent',t => {
  const {s,restart,readPaths,local}=fixture(t);
  const plan=s.propose(ctx,input);
  local.allowed=false;
  assert.throws(()=>s.act(action(plan,'confirm')));
  local.allowed=true;
  const after=restart();
  assert.equal(after.views('owner')[0].status,'blocked');
  assert.throws(()=>after.act(action(plan,'confirm')));
  assert.deepEqual(readPaths(),[]);
  after.clear('owner');
  assert.deepEqual(after.views('owner'),[]);
});

test('permission lost between two authorized sources cancels the uncompleted check with no replay',t => {
  const {s,approve,restart,root,local}=fixture(t);
  writeFileSync(join(root,'other.csv'),before);
  approve({...input,sources:[
    {path:'current.csv',label:'第一组',operation:'count'},
    {path:'other.csv',label:'第二组',operation:'count'},
  ]});
  const read=WorkspaceFiles.prototype.readVersionedSnapshot;
  const reads=t.mock.method(WorkspaceFiles.prototype,'readVersionedSnapshot',function(this:WorkspaceFiles,path:string) {
    const data=read.call(this,path);
    local.allowed=false;
    return data;
  });
  local.time=2002;
  assert.deepEqual(s.tick('owner'),[]);
  local.allowed=true;
  const restored=restart();
  assert.deepEqual(restored.tick('owner'),[]);
  assert.equal(restored.views('owner')[0].status,'blocked');
  assert.deepEqual(restored.views('owner')[0].comparisons,[]);
  assert.deepEqual(reads.mock.calls.map(c=>c.arguments[0]),['current.csv']);
});

test('changing a dependent measure retires its old agreement, while priority alone leaves it intact',t=>{
  const {s,approve,readPaths,local,restart}=fixture(t);
  approve();
  const tasks=[{taskId:'source',runId:'s1'},{taskId:'task',runId:'t1',dependsOn:['source']}];
  s.revise({...ctx,order:2,requestId:'first'},{kind:'priority',taskIds:['task']},tasks);
  assert.equal(s.views('owner')[0].status,'scheduled');
  s.revise({...ctx,order:3,requestId:'change'},{kind:'rework',taskIds:['source']},tasks);
  local.time=2100;
  const after=restart();
  assert.deepEqual(after.tick('owner'),[]);
  assert.equal(after.views('owner')[0].status,'blocked');
  assert.deepEqual(readPaths(),['before.csv']);
});
