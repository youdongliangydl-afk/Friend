// Controlled component contrast for C03. Use "node --import tsx" after npm run build.
// Real Pi remote tools are sequential. Exercise concurrent ANY + ALL at the host
// dispatch boundary. The second waiter intentionally loses its reply before any
// parent IPC. It must not be counted as a Pi-received tool result.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { deferred, eventually, fixture, model, repo, textOf, tool, toolNames, userTexts } from './pi-desktop-fixture.mjs';
import { PiHost } from '../src/pi/host.ts';
import { checklist } from './pi-durable-wait-check.mjs';
import { Coordinator } from '../src/pi/coordinator.ts';

const args=process.argv.slice(2);
const observe=args.includes('--observe');
const [primary,...rest]=args.filter(arg=>arg!=='--observe');
assert.deepEqual(rest,[]);
assert.ok(!process.env.FRIEND_TEST_CANDIDATE && !args.includes('--live'));
const build=JSON.parse(readFileSync(join(repo,'dist-pi/build-info.json')));

assert.ok(['any','all'].includes(primary));
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT);
const dir=resolve(process.env.FRIEND_PI_TEST_OUTPUT,'C03-dual-'+primary);
mkdirSync(dir);
const path=join(dir,'data');
mkdirSync(path);
for(const name of ['home','tmp','config','pi']) mkdirSync(join(dir,name));
Object.assign(process.env,{HOME:join(dir,'home'),TMPDIR:join(dir,'tmp'),XDG_CONFIG_HOME:join(dir,'config'),
  PI_CODING_AGENT_DIR:join(dir,'pi'),PI_OFFLINE:'1',USER:'friend-test',LOGNAME:'friend-test',SHELL:'/bin/sh',
  PATH:'/usr/bin:/bin:/usr/sbin:/sbin'});
const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim();
const sha=value=>createHash('sha256').update(value).digest('hex');
const write=(file,data)=>writeFileSync(join(dir,file),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const log=(kind,data={})=>appendFileSync(join(dir,'timeline.jsonl'),JSON.stringify({kind,at:Date.now(),...data})+'\n');
const keys=['A','B','P'];
const gates=Object.fromEntries(keys.map(k=>[k,deferred()]));
const end=deferred();
const held=new Set();
const prompt=k=>'核对受控样本 '+k;
const user='核对三项合成样本。';
const marker='C03-MUST-STAY-ABSENT.txt';
const sample={A:'ONLY_SHORT_2884',B:'LONG_HEAD_7335'+'.'.repeat(14000)+'LONG_TAIL_7398'};
const report={captured:false,mode:observe?'observe':'strict',commit,primary,
  buildSha:sha(readFileSync(join(repo,'dist-pi/build-info.json'))),sourceSha:build.sourceSha256,
  fixtureSha:sha(readFileSync(join(repo,'test/pi-desktop-fixture.mjs'))),
  checkerSha:sha(readFileSync(join(repo,'test/pi-durable-wait-check.mjs'))),app:'PiHost + Coordinator + bundled workers, no renderer',
  second:'same host route, concurrent with the worker, no second IPC delivery',childIds:{},receipt:{},requests:[],
  workerSha:sha(readFileSync(join(repo,'dist-pi/worker.mjs'))),driverSha:sha(readFileSync(import.meta.filename)),
  lockSha:sha(readFileSync(join(repo,'package-lock.json'))),sampleSha:sha(JSON.stringify(sample))};
assert.equal(build.commit,commit);
assert.equal(build.lockSha256,report.lockSha);
assert.equal(build.files['worker.mjs'],report.workerSha);
const server=await fixture((body,index)=>{
  const users=userTexts(body);
  const actor=keys.find(k=>users[0]===prompt(k))??'parent';
  const tail=body.messages.at(-1);
  const tools=body.messages.filter(m=>m.role==='tool');
  const receipt=tail.role==='tool'&&tail.tool_call_id;
  const r={index,actor,receipt,at:Date.now(),toolIds:tools.map(m=>m.tool_call_id),tools:toolNames(body),
    sha:sha(JSON.stringify(body)),holdsShort:JSON.stringify(body.messages).includes(sample.A)};
  log('request',r);report.requests.push(r);
  if(actor!=='parent'){
    assert.ok(!held.has(actor));held.add(actor);
    if(actor==='P') return {...tool('write',{path:marker,content:'unapproved'},'write_P'),hold:gates.P.promise};
    return {content:sample[actor],hold:gates[actor].promise};
  }
  if(index===0) return {tool:keys.map(k=>tool('spawn_agent',{title:'样本 '+k,prompt:prompt(k)},'spawn_'+k).tool)};
  if(receipt==='spawn_P'){
    for(const m of tools) report.childIds[m.tool_call_id.slice(-1)]=JSON.parse(textOf(m)).id;
    assert.equal(new Set(Object.values(report.childIds).filter(Boolean)).size,3);
    return tool('list_agents',{[primary==='any'?'waitForAny':'waitForAll']:keys.map(k=>report.childIds[k]),collectReady:true,timeoutMs:30000},'real_'+primary);
  }
  if(receipt==='real_'+primary) {
    report.parentReceived=JSON.parse(textOf(tail));
    return {content:'等待记录已读取。',hold:end.promise};
  }
  throw Error('Unexpected provider request');
});
const url=server.origin+'/v1';
assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url));
const host=new PiHost(path,join(repo,'dist-pi','worker.mjs'),{
  get:()=>({profiles:[{id:'local',model,baseUrl:url,locked:false,active:true}],permission:'ask',defaultMode:'followUp',desktop:{}}),
  model:()=>({model,baseUrl:url,apiKey:'friend-pi-desktop-fixture-key'}),web:()=>({provider:'duckduckgo'}),
},()=>{});
const coordinator=new Coordinator(host,{tools:()=>[]});
const service=Reflect.get(coordinator,'agents');
const waiters=Reflect.get(service,'waiters');
const real=host.extension.call;
let secondary;
host.extension.call=(session,name,args,signal,revision,callId)=>{
  const normal=real(session,name,args,signal,revision,callId);
  if(name!=='list_agents'||callId!=='real_'+primary) return normal;
  const ids=args.waitForAny??args.waitForAll;
  const params={collectReady:true,timeoutMs:30000,[primary==='any'?'waitForAll':'waitForAny']:ids};
  const second=primary==='any'?'all':'any';
  const capture=(kind,v,viaPi)=>{
    report.receipt[kind]=v;
    log('host-return',{route:kind,viaPi,receiptIds:v.receipts.map(x=>x.id),fetchIds:v.fetchIds,
      alreadyCollectedIds:v.alreadyCollectedIds,needsInputIds:v.needsInputIds,reason:v.reason});
    return v;
  };
  secondary=Promise.resolve(real(session,name,params,signal,revision,'host_only_'+second))
    .then(v=>capture(second,v,false)).catch(err=>{report.secondError=err.message;});
  report.overlap=ids.map(id=>({id,callbacks:waiters.get(id)?.size??0}));
  log('overlap',{owner:session.id,callId,other:'host_only_'+second,overlap:report.overlap});
  return Promise.resolve(normal).then(v=>capture(primary,v,true));
};
const snapshot=async name=>{
  const extra=host.catalog.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    .map(r=>r.name).filter(n=>/^pi_(?:wait|spawn)[a-z0-9_]*$/.test(n));
  const tables=Object.fromEntries([...extra,'commands','pi_input_handoffs','pi_input_receipts','pi_child_receipts','pi_tool_effects','pi_tool_attempts','pi_agent_checkpoints','pi_delegations','pi_child_reports','assistant_events','decisions']
    .map(k=>[k,host.catalog.db.prepare('SELECT * FROM '+k).all()]));
  const views=Object.fromEntries([report.parent,...Object.values(report.childIds)].map(id=>[id,host.view(id)]));
  const state={tables,views,counts:{requests:server.requests.length,reviews:server.reviews.length},
    waiterSizes:[...waiters].map(([id,v])=>({id,size:v.size})),sideEffect:existsSync(join(views[report.parent].session.workspace,marker))};
  write(name+'.json',state);
  await backup(host.catalog.db,join(dir,name+'.sqlite'));
  return state;
};
const check=(f,label)=>eventually(()=>{
  if(server.errors.length||report.secondError) throw Error(server.errors.join('/')||report.secondError);
  return f();
},label,16500);
try{
  await coordinator.start(async()=>{});
  const parent=host.create({title:'同一父会话的并发等待'});
  report.parent=parent.id; report.requestId=randomUUID();
  host.send({type:'send',id:parent.id,mode:'followUp',text:user,requestId:report.requestId});
  await check(()=>report.overlap&&held.size===3,'Concurrent waits not registered');
  assert.deepEqual(report.overlap.map(r=>r.callbacks),[2,2,2]);
  const idleCount=server.requests.length;
  await delay(350);
  report.idleDelta=server.requests.length-idleCount;
  assert.equal(report.idleDelta,0);
  await snapshot('01-overlap');
  // Both listeners are active before the first release. Force A to be the
  // first eligible child so losing the secondary reply is reproducible. The
  // desktop mixed case also releases A, B and the approval together.
  gates.A.resolve();
  log('release-short');
  await check(()=>report.receipt.any,'No ANY result for first completed child');
  gates.B.resolve();
  log('release-long');
  await check(()=>report.receipt.any && ['A','B'].every(k=>host.view(report.childIds[k]).session.status==='idle'),'No pair receipt');
  await snapshot('02-pair');
  gates.P.resolve();
  log('release-unapproved');
  await check(()=>report.receipt.all && report.parentReceived,'Both waiters must return');
  await secondary;
  const before=await snapshot('03-both-returned');
  assert.equal(before.sideEffect,false);
  assert.ok(before.views[report.childIds.P].pending.some(p=>p.kind==='approval'&&p.tool==='write'));
  assert.equal(report.receipt.all.reason,'attention');
  assert.ok(report.receipt.all.needsInputIds.includes(report.childIds.P));
  assert.ok(report.receipt.all.fetchIds.includes(report.childIds.B));
  const claimed=Object.values(report.receipt).flatMap(v=>v.receipts.map(x=>x.id));
  assert.deepEqual(claimed,[report.childIds.A]);
  assert.equal(waiters.size,0);
  assert.ok(JSON.stringify(before.views[report.childIds.B].messages).includes('LONG_TAIL_7398'));
  end.resolve();
  await check(()=>parent.status==='idle','Parent failed to settle');
  const after=await snapshot('04-parent');
  report.sideEffect=after.sideEffect;
  report.parentTools=after.views[parent.id].messages.filter(r=>r.role==='tool').map(r=>({id:r.entryId,call:r.callId,
    tool:r.tool,error:r.error,containsShort:r.text?.includes(sample.A)}));
  report.parentReceivedShort=report.parentTools.some(r=>r.containsShort);
  report.batchConsumedShort=after.tables.pi_agent_checkpoints.some(r=>r.child===report.childIds.A&&r.wait_state==='collected');
  report.shortBinding=after.tables.pi_child_receipts.find(r=>r.child===report.childIds.A);
  const prior=JSON.stringify(after.tables.pi_child_receipts);
  const short=await real(parent,'wait_agent',{id:report.childIds.A,requestId:report.shortBinding.request,readOnly:true,timeoutMs:0},
    new AbortController().signal,0,'inspect_only');
  report.inspectOnly={id:short.id,entryId:short.entryId,requestId:short.requestId,readOnly:short.readOnly,holdsShort:short.summary===sample.A};
  const getPage=(extra={})=>real(parent,'wait_agent',{
    id:report.childIds.B,readOnly:true,timeoutMs:0,...extra,
  },new AbortController().signal,0,'inspect_long');
  const page=await getPage();
  const tail=await getPage({entryId:page.entryId,offset:page.nextOffset,requestId:page.requestId});
  const stale=await Promise.allSettled([getPage({requestId:randomUUID()}),getPage({entryId:randomUUID(),offset:page.nextOffset})]);
  report.longRead={complete:page.summary+tail.summary===sample.B,readOnly:page.readOnly&&tail.readOnly,
    entry:page.entryId,request:page.requestId,nextOffset:page.nextOffset,staleRejected:stale.every(r=>r.status==='rejected')};
  const checked=await snapshot('05-inspected');
  report.inspectUnchanged=prior===JSON.stringify(checked.tables.pi_child_receipts);
  const {check:verify,result}=checklist();
  verify('race.actor-identity',()=>{
    assert.deepEqual(report.overlap.map(r=>r.callbacks),[2,2,2]);
    assert.equal(report.requests.filter(r=>r.actor==='parent').length,3);
    for(const k of keys) assert.equal(report.requests.filter(r=>r.actor===k).length,1);
    assert.equal(after.tables.pi_delegations.length,3);
    assert.equal(after.tables.commands.length,4);
    assert.equal(after.tables.assistant_events.length,0);
    assert.equal(after.tables.decisions.length,0);
  });
  verify('race.wait-targets',()=>{
    const rows=after.tables.pi_waits?.filter(r=>r.owner===parent.id&&r.turn===report.requestId&&r.policy===primary)??[];
    assert.equal(rows.length,1,'The Pi-issued wait must have one durable ledger entry');
    const [w]=rows;
    assert.equal(w.state,primary==='any'?'ready':'pending');
    assert.ok(!w.delivery && !w.authorized);
    const targets=after.tables.pi_wait_targets.filter(r=>r.wait_id===w.id);
    assert.deepEqual(targets.map(t=>t.child).sort(),Object.values(report.childIds).sort());
    for(const t of targets) assert.ok(after.tables.commands.some(c=>c.id===t.request && c.sid===t.child));
    assert.equal(after.tables.pi_spawn_ledger.length,3);
  });
  verify('race.no-false-receipt',()=>{
    const delivered=primary==='any';
    assert.equal(report.parentReceivedShort,delivered);
    assert.equal(report.batchConsumedShort,delivered);
    assert.equal(report.requests.at(-1).holdsShort,delivered);
    assert.equal(report.shortBinding.phase,delivered?'received':'reserved');
    assert.equal(report.shortBinding.call_id,delivered?'real_any':'host_only_any');
    assert.equal(report.shortBinding.parent_entry,delivered?report.parentTools.find(m=>m.call==='real_any').id:null);
    assert.equal(report.receipt.any.receipts.length,1);
    assert.equal(report.receipt.any.receipts[0].deliveryId,report.shortBinding.delivery);
    assert.equal(report.receipt.any.receipts[0].requestId,report.shortBinding.request);
    assert.equal(report.receipt.all.receipts.length,0);
    const ids=delivered?report.receipt.all.alreadyCollectedIds:report.receipt.all.reservedIds;
    assert.deepEqual(ids,[report.childIds.A]);
    const rows=readFileSync(host.catalog.get(parent.id).file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const toolRows=rows.filter(r=>r.message?.role==='toolResult' && !r.message.isError && r.message?.toolName==='list_agents');
    assert.equal(toolRows.length,1);
    assert.equal(toolRows[0].message.toolCallId,'real_'+primary);
    assert.equal(JSON.stringify(toolRows[0]).includes(sample.A),delivered);
    if(delivered) assert.equal(toolRows[0].id,report.shortBinding.parent_entry);
  });
  verify('race.read-only',()=>{
    assert.ok(report.inspectUnchanged && report.inspectOnly.readOnly && report.inspectOnly.holdsShort);
    assert.ok(report.longRead.complete && report.longRead.readOnly && report.longRead.staleRejected);
    assert.equal(report.longRead.nextOffset,12000);
    assert.deepEqual(after.counts,checked.counts);
    for(const table of Object.keys(after.tables)) assert.deepEqual(after.tables[table],checked.tables[table]);
    assert.equal(checked.sideEffect,false);
    assert.ok(!server.blocked.length && !server.errors.length);
  });
  report.verification=result();
  report.captured=true;
  report.passed=!observe && report.verification.failed.length===0;
  if(!observe && !report.passed) {
    console.error('Candidate invariant failures',report.verification.failed);
    process.exitCode=1;
  }
}catch(e){
  report.error=String(e.stack??e);
  console.error(report.error);
  process.exitCode=1;
}finally{
  for(const v of Object.values(gates)) v.resolve();
  end.resolve();
  coordinator.close();
  await host.close();
  await server.close();
  report.fixtureErrors=server.errors;
  report.blocked=server.blocked;
  report.counts=Object.fromEntries(['requests','titles','reviews','visualReviews','suggestions'].map(k=>[k,server[k].length]));
  write('result.json',report);
  console.log(JSON.stringify({dir,mode:report.mode,captured:report.captured,passed:report.passed,violations:report.verification?.failed.length,overlap:report.overlap,counts:report.counts,claimed:report.batchConsumedShort,parentReceived:report.parentReceivedShort}));
}
