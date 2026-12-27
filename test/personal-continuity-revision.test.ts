import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { continuityWriteAllowed, PersonalContinuity, type ContinuityTask } from '../src/pi/personal-continuity';

const ctx = { ownerId:'owner', matterId:'matter', requestId:'turn1', order:1 };
const tasks: ContinuityTask[] = [
  { taskId:'source', runId:'raw', paths:['inputs.csv'] },
  { taskId:'text', runId:'text1', paths:['responses.md'] },
  { taskId:'chart', runId:'chart1', dependsOn:['source'], paths:['old.svg'] },
  { taskId:'brief', runId:'brief1', dependsOn:['text','chart'], paths:['first.md'] },
];

function example(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'pi-revise-'));
  const dbFile = join(dir,'db.sqlite');
  let db = new DatabaseSync(dbFile);
  const service = () => new PersonalContinuity(db,()=>undefined);
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
  return {
    dir, s:service(),
    reopen:() => { db.close(); db = new DatabaseSync(dbFile); return service(); },
  };
}

test('a change to an intermediate result invalidates only downstream work, including after restart', t => {
  const {s,dir,reopen} = example(t);
  writeFileSync(join(dir,'first.md'),'original');
  const input = {kind:'rework',taskIds:['chart'],instruction:'调整图表统计范围'};
  const impact = s.revise(ctx,input,tasks);
  assert.deepEqual(impact.affected,['chart','brief']);
  assert.deepEqual(impact.retained,['source','text']);
  assert.ok(impact.protectedPaths.includes('first.md'));
  assert.equal(s.current('owner','matter','brief','brief1'),false);
  assert.equal(s.current('owner','matter','chart','chart1'),false);
  assert.equal(s.current('owner','matter','text','text1'),true);
  assert.equal(s.bindRun('owner','matter','brief',1,'brief1'),false);
  assert.equal(s.bindRun('owner','matter','chart',1,'chart2'),true);
  const after = reopen();
  assert.deepEqual(after.revise(ctx,input,tasks),{...impact,duplicate:true});
  assert.equal(after.current('owner','matter','chart','chart2'),true);
  assert.equal(after.current('owner','matter','chart','chart1'),false);
  assert.equal(after.current('owner','matter','brief','brief1'),false);
  assert.equal(after.bindRun('owner','matter','brief',1,'brief2'),true);
  assert.equal(after.bindRun('owner','matter','brief',1,'late'),false);
  assert.equal(after.bindRun('owner','matter','brief',1,'brief3','brief2'),true);
  assert.equal(after.bindRun('owner','matter','brief',1,'brief2','brief3'),false);
  assert.equal(after.current('owner','matter','brief','brief2'),false);
  assert.equal(after.current('owner','matter','brief','brief3'),true);
  assert.equal(readFileSync(join(dir,'first.md'),'utf8'),'original');
  assert.deepEqual(after.revisionView('owner','matter',tasks.slice(1)),{
    matterId:'matter',revision:1,affected:['old.svg','first.md'],retained:['responses.md'],priority:[],excluded:[],
  });
});

test('priority keeps every task and review. Scope archives only excluded work and invalidates consumers',t => {
  const {s,reopen} = example(t);
  const first = s.revise(ctx,{kind:'priority',taskIds:['chart']},tasks);
  assert.deepEqual(first.priority,['chart']);
  assert.deepEqual(first.retained,tasks.map(t => t.taskId));
  assert.deepEqual(first.affected,[]);
  assert.deepEqual(first.excluded,[]);
  assert.equal(s.current('owner','matter','brief','brief1'),true);
  const scope = s.revise({...ctx,order:2,requestId:'turn2'},{kind:'scope',taskIds:['source','chart','brief']},tasks);
  assert.deepEqual(scope.excluded,['text']);
  assert.deepEqual(scope.affected,['brief']);
  assert.deepEqual(scope.retained,['source','chart']);
  assert.equal(s.current('owner','matter','text','text1'),false);
  assert.equal(s.bindRun('owner','matter','text',2,'text2'),false);
  assert.equal(s.bindRun('owner','matter','brief',2,'brief2'),true);
  const restored = s.revise({...ctx,order:3,requestId:'turn3'},{kind:'scope',taskIds:tasks.map(t => t.taskId)},tasks);
  assert.deepEqual(restored.affected,['text','brief']);
  assert.equal(s.bindRun('owner','matter','brief',2,'late'),false);
  assert.equal(s.bindRun('owner','matter','text',3,'text1'),false);
  assert.equal(s.bindRun('owner','matter','text',3,'text2'),true);
  assert.equal(s.bindRun('owner','matter','brief',3,'brief3'),true);
  const r = reopen();
  assert.equal(r.current('owner','matter','brief','brief2'),false);
  assert.equal(r.current('owner','matter','text','text1'),false);
  assert.equal(r.current('owner','matter','text','text2'),true);
  assert.equal(r.current('owner','matter','brief','brief3'),true);
  assert.equal(r.impact('owner','matter')?.revision,3);
});

test('host dependencies cannot be erased by a model. Unordered changes and malformed edges do not alter the latest plan',t => {
  const {s} = example(t);
  const first = s.revise(ctx,{kind:'rework',taskIds:['text'],dependencies:[{taskId:'chart',dependsOn:['text']}]},tasks);
  assert.deepEqual(first.affected,['text','chart','brief']);
  const later = {...ctx,order:2,requestId:'turn2'};
  for (const bad of [
    {kind:'rework',taskIds:['foreign']},{kind:'scope',taskIds:[]},{kind:'priority',taskIds:['chart','chart']},
    {kind:'rework',taskIds:['text'],dependencies:[{taskId:'source',dependsOn:['brief']}]},
    {kind:'rework',taskIds:['chart'],dependencies:[{taskId:'chart',dependsOn:['outside']}]},
    {kind:'rework',taskIds:['text'],permission:'allow'},
  ]) assert.throws(()=>s.revise(later,bad,tasks));
  assert.throws(()=>s.revise({...later,order:1},{kind:'rework',taskIds:['chart']},tasks));
  assert.throws(()=>s.revise(ctx,{kind:'rework',taskIds:['chart']},tasks));
  assert.throws(()=>s.revise(later,{kind:'rework',taskIds:['chart']},tasks.slice(1)));
  assert.deepEqual(s.impact('owner','matter'),first);
  const second = s.revise(later,{kind:'rework',taskIds:['source']},tasks);
  assert.deepEqual(second.affected,['source','chart','brief']);
  assert.equal(s.bindRun('owner','matter','text',1,'text2'),true);
  assert.equal(s.current('owner','matter','text','text1'),false);
  assert.equal(s.current('owner','matter','text','text2'),true);
  assert.equal(s.bindRun('owner','matter','chart',1,'stale'),false);
  assert.equal(s.impact('other','matter'),undefined);
  assert.equal(s.bindRun('other','matter','chart',2,'new'),false);
  s.clear('other');
  assert.deepEqual(s.impact('owner','matter'),second);
  s.clear('owner');
  assert.equal(s.impact('owner','matter'),undefined);
});

test('a revision can publish a separate file, never an old name or an overlapping path',()=>{
  const protectedPaths=['Reports/Café.csv','brief.md'];
  for (const target of ['reports/Cafe\u0301.csv','Reports','./brief.md','brief.md/result','../other.csv','/other.csv']) {
    assert.equal(continuityWriteAllowed(protectedPaths,['new.md',target]),false);
  }
  assert.equal(continuityWriteAllowed(protectedPaths),false);
  assert.equal(continuityWriteAllowed(protectedPaths,[]),false);
  assert.equal(continuityWriteAllowed(protectedPaths,['Reports/v2.csv','brief-update.md']),true);
});

test('host-visible accepted source and consumed digest identify an omitted dependency, not another version or workspace',t=>{
  const {s}=example(t);
  const file={path:'approved.csv',sha256:'d'.repeat(64)};
  const rows: ContinuityTask[]=[
    {taskId:'data',workspace:'/project',outputs:[file]},
    {taskId:'consumer',workspace:'/project',inputs:[file]},
    {taskId:'old',workspace:'/project',inputs:[{...file,sha256:'e'.repeat(64)}]},
    {taskId:'copy',workspace:'/different',inputs:[file]},
    {taskId:'index',workspace:'/project',dependsOn:['consumer']},
  ];
  const next=s.revise(ctx,{kind:'rework',taskIds:['data']},rows);
  assert.deepEqual(next.affected,['data','consumer','index']);
  assert.deepEqual(next.retained,['old','copy']);
  assert.deepEqual(next.protectedPaths,['approved.csv']);
  assert.throws(()=>s.revise({...ctx,order:2,requestId:'later'},{kind:'rework',taskIds:['old'],outputs:[file]},rows));
});
