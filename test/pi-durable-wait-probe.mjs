// Isolated, synthetic only. Run from the repository after npm run build.
// FRIEND_PI_TEST_OUTPUT=<fresh directory> node test/pi-durable-wait-probe.mjs C01-single [candidate executable]
// The desktop answers come exclusively from pi-desktop-fixture's loopback SSE endpoint.
// Strict by default. --observe preserves baseline failures as observations. Neither
// mode may widen isolation, change an installed app or inject a signed breakpoint.
// Signed: set FRIEND_PI_TEST_BINDING to the verified candidate binding JSON.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames,
  userTexts } from './pi-desktop-fixture.mjs';

import { armWaitCut } from './pi-durable-wait-cut.mjs';
import { checkDesktop } from './pi-durable-wait-check.mjs';
const cli=process.argv.slice(2);
const observe=cli.includes('--observe');
const args=cli.filter(arg=>arg!=='--observe');
assert.ok(args.length<=2 && args.every(arg=>!arg.startsWith('--')), 'Use <scenario> [candidate executable] [--observe]');
const [scenario, exe] = args;
const cases = {
  'C01-single': ['A'], 'C01-group': ['A','B'], 'C01-live': ['A','B'],
  'C03-mixed': ['A','B','P'], 'C04-stop': ['A'], 'C04-steer': ['A'],
  'C04-timeout': ['A'], 'C04-expiry': ['A'],
  'C01-authorized':['A'], 'C01-authorized-queue':['A'], 'C01-ungranted':['A'],
  'C02-early':['A'], 'C03-any':['A','B'],
  'C03-first-A':['A','B'], 'C03-first-B':['A','B'], 'C03-incomplete':['A','B'],
  'C05-created':['A'], 'C05-admit':['A'], 'C05-bound':['A'], 'C05-dispatch':['A'],
  'C05-repeat':['A'], 'C05-conflict':['A'],
};
const spawnCut=['C05-created','C05-admit','C05-bound','C05-dispatch'].includes(scenario);
const replaySpawn=['C05-repeat','C05-conflict'].includes(scenario);
const firstOnly=scenario==='C03-first-A'||scenario==='C03-first-B';
const winner=scenario==='C03-first-B'?'B':'A';
const grant=firstOnly||scenario==='C03-incomplete'||['C01-authorized','C01-authorized-queue'].includes(scenario);
const freezeCut=grant || scenario==='C01-ungranted';
const queued=['C01-single','C01-group','C01-live','C01-authorized-queue'].includes(scenario);
assert.ok(Object.hasOwn(cases, scenario), 'Choose '+Object.keys(cases).join(' | '));
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT, 'Set FRIEND_PI_TEST_OUTPUT');
assert.ok(!process.env.FRIEND_TEST_CANDIDATE && !process.argv.includes('--live'));
if (exe) {
  assert.ok(isAbsolute(exe) && /^Friend-Pi-[a-zA-Z0-9-]+$/.test(basename(exe)));
  assert.ok(!realpathSync(exe).startsWith('/Applications/'));
  assert.equal(realpathSync(exe),exe);
  assert.ok(process.env.FRIEND_PI_TEST_BINDING,'Require a pinned candidate manifest');
  const binding=JSON.parse(readFileSync(process.env.FRIEND_PI_TEST_BINDING));
  assert.equal(binding.executable,exe);
  assert.equal(binding.signatureAndIdentifier,true);
  assert.equal(binding.dirty,false);
  assert.equal(realpathSync(binding.application),binding.application);
  assert.equal(exe,join(binding.application,'Contents','MacOS',basename(exe)));
  assert.ok(binding.application.endsWith('/'+basename(exe)+'.app'));
  execFileSync('codesign',['--verify','--deep','--strict',binding.application]);
  assert.ok(!spawnCut && !freezeCut, 'Mid-commit cuts are development-only');
}
const dest = resolve(process.env.FRIEND_PI_TEST_OUTPUT,scenario);
mkdirSync(dirname(dest), {recursive:true});
mkdirSync(dest); // Never overwrite an earlier attempt.
process.env.TMPDIR = dest;
delete process.env.FRIEND_PI_TEST_KEEP_PROFILE;
const sha = value => createHash('sha256').update(value).digest('hex');
const fileSha = path => sha(readFileSync(path));
const dist = exe ? resolve(dirname(exe),'../Resources/app/dist-pi') : join(repo,'dist-pi');
const build = JSON.parse(readFileSync(join(dist,'build-info.json')));
if(exe) {
  const binding=JSON.parse(readFileSync(process.env.FRIEND_PI_TEST_BINDING));
  assert.equal(build.commit,binding.commit);
  assert.equal(build.sourceSha256,binding.exactSource);
  assert.equal(fileSha(join(dist,'build-info.json')),binding.manifestSha256);
  assert.equal(build.productName,basename(exe));
  const bundleId=execFileSync('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',join(binding.application,'Contents/Info.plist')],{encoding:'utf8'}).trim();
  assert.equal(bundleId,build.bundleId);
  assert.equal(build.dirty,false);
}
assert.equal(build.files['main.cjs'],fileSha(join(dist,'main.cjs')));
assert.equal(build.files['worker.mjs'],fileSha(join(dist,'worker.mjs')));
assert.equal(build.lockSha256,fileSha(join(repo,'package-lock.json')));
const write = (name,value) => writeFileSync(join(dest,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const event = (kind,data={}) => appendFileSync(join(dest,'timeline.jsonl'),JSON.stringify({at:Date.now(),kind,...data})+'\n');
const agentKeys = cases[scenario];

const main = '请独立核对指定的本地样本，汇总各项核对码。';
const later = ['后续第一条，保留核对码。','后续第二条，说明来源。'];
const steer = '终止原汇总，本轮仅回复改向已收到。';
const prompt = key => '独立核对样本 '+key+'，回传对应的核对码。';
const expected = { A:'OBS_ALDER_0841', B:'OBS_BIRCH_1973', P:'OBS_CEDAR_2950' };
const marker = 'DO_NOT_CREATE_006.txt';
const source = '006-sample.txt';
const roleId = { main:randomUUID(), first:randomUUID(), second:randomUUID(), steer:randomUUID() };
const proof = {
  scenario, mode:observe?'observe':'strict', captured:false, roleId, grant, queued, spawnCut, freezeCut,
  helpers:Object.fromEntries(['cut','check'].map(k=>[k,fileSha(join(repo,'test/pi-durable-wait-'+k+'.mjs'))])),
  inspections:[], requests:[], input:{main,later,steer,agentKeys}, started:Date.now(),
  executableSha:exe?fileSha(exe):null, bundleId:build.bundleId??null, product:build.productName, commit:build.commit,
  dirty:build.dirty, fixtureSha:fileSha(join(repo,'test/pi-desktop-fixture.mjs')),
  driverSha:fileSha(import.meta.filename), buildSha:fileSha(join(dist,'build-info.json')),
  sourceSha:build.sourceSha256, mainSha:fileSha(join(dist,'main.cjs')), workerSha:fileSha(join(dist,'worker.mjs')),
  devSourceCommit:exe ? null : execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),
  lockSha:fileSha(join(repo,'package-lock.json')), pi:JSON.parse(readFileSync(join(repo,'node_modules/@earendil-works/pi-coding-agent/package.json'))).version,
  kind:exe?'isolated candidate, controlled SSE':'isolated hidden development Electron, controlled SSE',
  appRuns:[], stages:[], errors:[], releases:[], children:{}, unexpected:[],
  parentWork:grant?'ordinary, one explicit waitSummary on first send':'ordinary, no automatic cross-restart authorization', requestSource:'loopback test endpoint',
  excluded:['live provider','Personal delivery acceptance','sleep','system or project permission changes'],
};
write('input.json',proof);
const gates = Object.fromEntries(agentKeys.map(k=>[k,deferred()]));
const issueWait = deferred();
const held = new Set();
const timeoutMs = scenario==='C04-timeout'?1600:scenario==='C04-expiry'?2000:60000;
const spawn = k => tool('spawn_agent',{title:'样本 '+k,prompt:prompt(k),...(k==='P'?{}:{readFiles:[source]})},'spawn_'+k).tool;
const heldAnswer = k => k==='P'
  ? {...tool('write',{path:marker,content:'must remain absent'},'write_P'),hold:gates[k].promise}
  : {hold:gates[k].promise,content:expected[k]+(scenario==='C03-mixed' && k==='B' ? '.'.repeat(13200)+'OBS_TAIL_7284' : '')};
const parse = message => { try { return JSON.parse(textOf(message)); } catch { return {unparsed:textOf(message).slice(0,180)}; } };
let parent, app, page, procHandle, round=-1, workspace;
let spawnRound=0;
const server = await fixture((body,index)=>{
  const users=userTexts(body);
  const tail=body.messages.at(-1);
  const tools=body.messages.filter(m=>m.role==='tool');
  const receipt=tail.role==='tool'?tail.tool_call_id:undefined;
  const child=(replaySpawn?['A','B']:agentKeys).find(k=>users[0]===prompt(k));
  const log={index,round,actor:child??'parent',time:Date.now(),tail:tail.role,receipt,
    users:users.map(u=>u.slice(0,600)),sha:sha(JSON.stringify(body)),model:body.model,stream:body.stream,
    tools:toolNames(body),toolCalls:tools.map(m=>m.tool_call_id),
    returnedMarkers:Object.values(expected).filter(m=>JSON.stringify(body.messages).includes(m))};
  log.roles=body.messages.map(m=>m.role);
  log.followUpLeak=later.some(x=>JSON.stringify(body.messages).includes(x));
  log.originalCount=users.filter(x=>x===main).length;
  log.partialLeak=JSON.stringify(body.messages).includes('操作已取消');
  log.replayedTool=body.messages.some(m=>m.tool_calls?.length || m.role==='tool');
  log.hasInputStamp=JSON.stringify(body.messages).includes('forestInput');
  proof.requests.push(log);
  event('request',log);
  if(child){
    if(child!=='P' && !receipt) return tool('read',{path:source},'read_'+child);
    if(child!=='P') {
      assert.equal(receipt,'read_'+child);
      assert.ok(textOf(tail).includes(expected[child]),'No source read receipt for '+child);
    }
    if(replaySpawn && (held.has(child)||child==='B')) return expected[child];
    if(held.has(child)) { proof.unexpected.push(log); return '重复请求已记录'; }
    held.add(child);
    event('child-held',{child,index});
    return heldAnswer(child);
  }
  if(users.includes(steer)) return '已收到改向。';
  if(later.includes(lastUser(body))) return '已收到后续输入 '+(later.indexOf(lastUser(body))+1);
  if(users.length===1 && users[0]===main && !receipt && index===0)
    return {tool:agentKeys.map(spawn)};
  if(receipt?.startsWith('spawn_')){
    if(replaySpawn) {
      spawnRound++;
      if(spawnRound===1){
        proof.children.A=parse(tail).id;
        assert.ok(proof.children.A,'First spawn did not return a child');
        const retry=spawn(scenario==='C05-repeat'?'A':'B');
        return {tool:{...retry,id:'spawn_A'}};
      }
      if(spawnRound===2){
        proof.repeatedSpawn={id:parse(tail).id,hash:sha(textOf(tail))};
        return {...tool('wait_agent',{id:proof.children.A,timeoutMs},'wait_single'),hold:issueWait.promise};
      }
      throw Error('Unexpected repeated spawn');
    }
    for(const m of tools.filter(m=>m.tool_call_id.startsWith('spawn_'))){
      const k=m.tool_call_id.slice('spawn_'.length);
      const childId=parse(m).id;
      assert.ok(childId,'Missing child id '+JSON.stringify(parse(m)));
      proof.children[k]=childId;
    }
    const ids=agentKeys.map(k=>proof.children[k]);
    assert.equal(new Set(ids.filter(Boolean)).size,agentKeys.length);
    const all=tool('list_agents',{waitForAll:ids,collectReady:true,timeoutMs},'wait_all').tool;
    const any=tool('list_agents',{waitForAny:ids,collectReady:true,timeoutMs},'wait_any').tool;
    const wait=tool('wait_agent',{id:ids[0],timeoutMs},'wait_single').tool;
    const calls=scenario==='C03-mixed'?[any,all]:(scenario==='C03-any'||firstOnly)?[any]:ids.length>1?[all]:[wait];
    event('wait-planned',{ids,calls});
    return {tool:calls,hold:issueWait.promise};
  }
  if(receipt?.startsWith('wait_')){
    event('wait-tool-returned',{receipt,result:parse(tail)});
    if(scenario==='C03-any' && receipt==='wait_any')
      return tool('list_agents',{waitForAll:agentKeys.map(k=>proof.children[k]),collectReady:true,timeoutMs},'wait_all');
    if(scenario==='C03-mixed' && receipt==='wait_all')
      return tool('wait_agent',{id:proof.children.B,timeoutMs:0},'wait_long');
    return '已记录本轮等待返回值。';
  }
  if(round>0 && grant) {
    event('recovered-summary',{index,round});
    return '只读汇总已接收 '+expected[winner];
  }
  if(lastUser(body).includes('后台子任务完成事件') || JSON.stringify(body.messages).includes(expected.A)) {
    event('late-summary-request',{index,round});
    return '已记录迟到的原始结果。';
  }
  proof.unexpected.push(log);
  return '意外请求已留证，停止继续调用工具。';
});
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(server.origin));
const client = await isolatedApp(server,exe,{hidden:true,profileName:'wait-'+scenario});
const dbFile=join(client.data,'friend-pi.sqlite');
const tableNames=['commands','pi_input_handoffs','pi_child_receipts','pi_tool_effects','pi_tool_attempts','pi_review_usage','pi_input_receipts','pi_agent_checkpoints','pi_delegations','pi_child_reports',
  'assistant_events','decisions','external_calls','pi_personal_delivery_reports'];
function readDb(f){
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try { db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON;'); return f(db); } finally { db.close(); }
}
function scan(db) {
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name);
  const tables={};
  for(const name of names.filter(n=>tableNames.includes(n)||/wait|spawn|delivery_claim|child_receipt|recovery_progress/.test(n))){
    assert.match(name,/^[a-zA-Z0-9_]+$/);
    tables[name]=db.prepare('SELECT * FROM '+name).all();
  }
  const sessions=db.prepare('SELECT data FROM sessions').all().map(r=>JSON.parse(r.data))
    .filter(s=>s.id===parent||s.parentId===parent);
  return {sessions,tables,names};
}
const now = () => readDb(scan);
const act = action=>page.evaluate(a=>window.friendPi.act(a),action);
const view = id=>page.evaluate(i=>window.friendPi.view(i),id);
const check = (pred,description,timeout=25000)=>eventually(async()=>{
  if(server.errors.length) throw Error(server.errors.join(' / '));
  return pred();
},description,timeout);
const counts = () => Object.fromEntries(['requests','titles','suggestions','reviews','visualReviews'].map(k=>[k,server[k].length]));
function release(k) {
  proof.releases.push({at:Date.now(),key:k});
  event('release',{key:k});
  (k==='wait'?issueWait:gates[k]).resolve();
}
function recordHttp() {
  return ['requests','titles','suggestions','reviews','visualReviews'].flatMap(kind=>server[kind].map(({receivedAt,finishedAt,abortedAt,body},i)=>({
    kind,i,receivedAt,finishedAt,abortedAt,model:body.model,stream:body.stream,sha:sha(JSON.stringify(body)),
    users:userTexts(body).map(u=>u.slice(0,600)),tail:body.messages.at(-1)?.role,
    toolResults:body.messages.filter(m=>m.role==='tool').map(m=>({id:m.tool_call_id,sha:sha(textOf(m)),length:textOf(m).length})),
    markers:Object.values(expected).filter(m=>JSON.stringify(body.messages).includes(m)),
    fixtureUsage:finishedAt?{prompt:120,completion:15}:null,
  })));
}
function files() {
  const list={};
  for(const name of readdirSync(workspace,{recursive:true})){
    const p=join(workspace,name);
    if(statSync(p).isFile()) list[name]={bytes:statSync(p).size,sha:fileSha(p)};
  }
  return list;
}
async function snapshot(tag,offline=false) {
  const path=join(dest,tag);
  mkdirSync(path);
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try { await backup(db,join(path,'state.sqlite')); } finally { db.close(); }
  const copy=new DatabaseSync(join(path,'state.sqlite'),{readOnly:true});
  let state;
  try { state=scan(copy); assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check,'ok'); } finally {copy.close();}
  const meta={tag,at:Date.now(),round,offline,counts:counts(),files:files(),
    states:state.sessions.map(s=>({id:s.id,parent:s.parentId,status:s.status,pi:s.piSessionId})),
    waits:state.tables.pi_agent_checkpoints,delegations:state.tables.pi_delegations,
    durable:state.tables.pi_waits??[],targets:state.tables.pi_wait_targets??[],spawns:state.tables.pi_spawn_ledger??[],
    receipts:state.tables.pi_child_receipts?.map(({owner,turn,child,request,status,entry,delivery,channel,call_id,parent_pi,parent_entry,phase,invalidated})=>
      ({owner,turn,child,request,status,entry,delivery,channel,call_id,parent_pi,parent_entry,phase,invalidated})),
    handoffs:state.tables.pi_input_handoffs?.map(({sid,request_id,operation_id,revision,entry_id,phase})=>({sid,request_id,operation_id,revision,entry_id,phase})),
    commands:state.tables.commands.map(({sid,id,state})=>({sid,id,state})),
    reports:state.tables.pi_child_reports.length,internal:state.tables.assistant_events.length,
    personal:state.tables.pi_personal_delivery_reports?.length,transcripts:{},views:{}};
  write(tag+'/db.json',state);
  for(const s of state.sessions){
    const dir=join(client.data,'pi-sessions',s.id);
    if(existsSync(dir)) for(const name of readdirSync(dir).filter(x=>x.endsWith('.jsonl'))){
      const original=join(dir,name);
      const copy=join(path,s.id+'-'+name);
      copyFileSync(original,copy);
      const rows=readFileSync(copy,'utf8').trim().split('\n').filter(Boolean).map(r=>JSON.parse(r));
      meta.transcripts[s.id]={sha:fileSha(copy),rows:rows.map(({type,id,parentId,message:m})=>({
        type,id,parentId,role:m?.role,tool:m?.toolName,call:m?.toolCallId,isError:m?.isError,stop:m?.stopReason,
        childResult:m?.toolName==='spawn_agent'?parse(m).id:undefined,
        calls:Array.isArray(m?.content)?m.content.filter(c=>c.type==='toolCall').map(c=>c.id):undefined,
        markers:Object.values(expected).filter(x=>JSON.stringify(m??{}).includes(x)),
      }))};
    }
    if(!offline){
      const v=await view(s.id);
      write(tag+'/'+s.id+'.view.json',v);
      meta.views[s.id]={status:v.session.status,waitStatus:v.waitStatus??[],queue:v.queue.map(q=>({id:q.id,status:q.status,mode:q.mode})),
        pending:v.pending.map(p=>({id:p.id,kind:p.kind,tool:p.tool})),
        longTail:JSON.stringify(v.messages).includes('OBS_TAIL_7284')};
    }
  }
  if(!offline) await page.screenshot({path:join(path,'parent.png'),scale:'css',animations:'disabled'});
  write(tag+'/http.json',recordHttp());
  write(tag+'/summary.json',meta);
  proof.stages.push(meta);
  event('snapshot',{tag,at:meta.at,counts:meta.counts});
  return meta;
}
async function open(){
  round++;
  ({app,page}=await client.launch());
  procHandle=app.process();
  const identity=await app.evaluate(({app,BrowserWindow})=>({id:process.pid,exe:app.getPath('exe'),name:app.getName(),
    packaged:app.isPackaged,data:app.getPath('userData'),appPath:app.getAppPath(),electron:process.versions.electron,
    hidden:BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused())}));
  assert.equal(identity.id,app.process().pid);
  assert.equal(identity.data,client.data);
  assert.equal(identity.packaged,!!exe);
  if(exe) {
    assert.equal(realpathSync(identity.exe),exe);
    assert.equal(identity.name,basename(exe));
  }
  assert.ok(identity.exe.includes(exe?'/Contents/MacOS/Friend-Pi-':repo+'/node_modules/electron/'));
  assert.ok(identity.hidden);
  assert.ok(realpathSync(client.root).startsWith(realpathSync(dest)+sep));
  proof.appRuns.push({at:Date.now(),...identity});
  event('launched',{round,identity});
  page.on('pageerror',e=>proof.errors.push(e.message));
  await page.getByRole('button',{name:'新建会话',exact:true}).first().waitFor();
  if(!parent){
    const created=await act({type:'new',title:'持久等待 '+scenario});
    parent=proof.parent=created.id;
    workspace=(await view(parent)).session.workspace;
    assert.ok(realpathSync(workspace).startsWith(realpathSync(client.root)+sep));
    writeFileSync(join(workspace,source),Object.values(expected).join('\n')+'\n',{flag:'wx'});
    copyFileSync(join(workspace,source),join(dest,source));
    proof.inputSha=fileSha(join(workspace,source));
    event('session',{parent,workspace,requestId:roleId.main});
  }
  const button=page.locator('[data-session-id="'+parent+'"] button').first();
  await button.waitFor();
  await button.click();
  await page.locator('[data-session-id="'+parent+'"] button[aria-current="true"]').first().waitFor();
}
async function send(requestId,text,mode='followUp') {
  const extra=grant && requestId===roleId.main?{waitSummary:true}:{};
  event('user-action',{requestId,text,mode,parent,...extra});
  await act({type:'send',id:parent,requestId,text,mode,...extra});
}
async function queue() {
  await send(roleId.first,later[0]);
  await send(roleId.first,later[0]); // Same ID twice. Do not infer identity from text.
  await send(roleId.second,later[1]);
  assert.deepEqual((await view(parent)).queue.map(q=>q.id),[roleId.first,roleId.second]);
}
async function kill() {
  const proc=app.process();
  assert.equal(proc.pid,proof.appRuns.at(-1).id);
  assert.ok(!proc.signalCode&&proc.exitCode===null);
  const exited=once(proc,'exit');
  event('main-kill',{pid:proc.pid});
  assert.ok(proc.kill('SIGKILL'));
  const [code,signal]=await exited;
  assert.equal(signal,'SIGKILL');
  event('main-exit',{code,signal});
}
async function closeWindow() {
  await client.closeWindow().catch(error=>{
    if(procHandle?.signalCode!=='SIGKILL') throw error;
    event('closed-after-kill',{message:error.message});
  });
}
// Use only public Work view and read-only IPC. Check the identical projection
// before/after both valid and stale lookups. Never click retry or resume.
async function inspectResults(n) {
  const status=(await view(parent)).waitStatus??[];
  const supported=await page.evaluate(()=>typeof window.friendPi.waitResult==='function');
  const read=input=>page.evaluate(async x=>{
    try {
      const r=await window.friendPi.waitResult(x);
      return r==null?{ok:false}:{ok:true,status:r.status,text:r.text,next:r.next};
    }
    catch { return {ok:false}; }
  },input);
  const snapshot=()=> {
    const {tables}=now();
    return sha(JSON.stringify(Object.fromEntries(Object.entries(tables).filter(([name])=>
      /wait|spawn|child_receipt|agent_checkpoints|commands|assistant_events|input_handoffs/.test(name)))));
  };
  const audit={n,supported,found:status.length,before:snapshot(),counts:counts(),reads:[]};
  if(supported) for(const s of status) for(const t of s.targets.filter(t=>t.readable)) {
    const input={id:parent,waitId:s.id,child:t.child,request:t.request};
    const result=await read(input);
    let text=result.text??'', next=result.next, pages=1;
    while(result.ok && Number.isSafeInteger(next) && next>0 && pages<8){
      const page=await read({...input,offset:next});
      if(!page.ok || (page.next!==undefined && page.next<=next)) break;
      text+=page.text??''; next=page.next; pages++;
    }
    const bad=await Promise.all(['waitId','child','request','id'].map(k=>read({...input,[k]:randomUUID()})));
    const again=await read(input);
    audit.reads.push({...input,ok:result.ok,returned:result.status,pages,hash:sha(text),
      stable:JSON.stringify(result)===JSON.stringify(again),length:text.length,
      markers:Object.keys(expected).filter(k=>text.includes(expected[k])),tail:text.includes('OBS_TAIL_7284'),
      staleDenied:bad.every(r=>r.ok===false)});
  }
  audit.after=snapshot();
  audit.countsAfter=counts();
  proof.inspections.push(audit);
  event('read-only-result',audit);
}
const trapAt=child=>armWaitCut(app,{parent,data:client.data,scenario,dest,child,check});
async function cutAt(trap) {
  const outcome=await trap();
  proof.cut=outcome.trap;
  event('main-exit',outcome);
  await delay(400);
}
function waitIn(state) {
  const t=now().tables;
  const record=t.pi_waits?.find(w=>w.owner===parent && w.turn===roleId.main && w.policy==='single');
  return record?.state===state || t.pi_agent_checkpoints.some(r=>r.wait_state===state);
}
async function run() {
  await open();
  await snapshot('00-ready');
  const trap=spawnCut?await trapAt():null;
  await send(roleId.main,main);
  if(trap){
    await cutAt(trap);
    proof.spawnTrap=proof.cut;
    const cut=await snapshot('01-after-cut',true);
    assert.equal(cut.delegations.length,1);
    assert.equal(cut.delegations[0].owner,parent);
    const child=cut.delegations[0].child;
    assert.equal(child,proof.cut.row.child);
    proof.children.A=child;
    const cmd=cut.commands.find(c=>c.sid===child);
    if(scenario==='C05-created') assert.equal(cmd,undefined);
    else assert.equal(cmd?.id,proof.cut.row.id);
    const returns=cut.transcripts[parent].rows.filter(r=>r.call==='spawn_A');
    proof.postDisconnect=returns;
    // The parent's spawn return may precede a cold child's first IPC. Do not
    // confuse this successful dispatch receipt with the child consuming its input.
    if(scenario==='C05-dispatch')
      assert.ok(returns.every(r=>r.isError===true || r.childResult===child));
    else assert.ok(returns.every(r=>r.isError===true && !r.childResult));
    assert.ok(cut.transcripts[parent].rows.some(r=>r.calls?.includes('spawn_A')));
  } else {
    await check(()=>held.size===agentKeys.length && Object.keys(proof.children).length===agentKeys.length &&
      (!replaySpawn || proof.repeatedSpawn),'Missing held child or spawn receipt');
    await snapshot('01-spawned');
    if(scenario==='C01-group'||scenario==='C02-early'){
      release('A');
      await check(()=>now().tables.pi_delegations.some(r=>r.child===proof.children.A&&r.entry),'Missing early receipt');
      await snapshot('02-preexisting');
    }
    if(scenario==='C03-mixed'){
      for(const k of agentKeys) release(k);
      await check(()=>now().tables.pi_delegations.filter(x=>x.entry).length===2,'Missing completed child');
      await check(async()=> (await view(proof.children.P)).pending.some(p=>p.tool==='write'&&p.kind==='approval'),'Missing approval');
      await snapshot('02-preexisting');
    }
    release('wait');
    if(scenario==='C03-mixed'||scenario==='C02-early'){
      await check(async()=> (await view(parent)).session.status==='idle','No wait result');
      await snapshot(scenario==='C03-mixed'?'03-mixed':'03-early');
    } else {
      if(agentKeys.length===1) await check(()=>waitIn('waiting'),'Single waiter never registered');
      else await check(async()=> (await view(parent)).messages.some(m=>m.tool==='list_agents'&&m.running),'Group wait never started');
      if(scenario==='C04-expiry'){
        const t=now().tables;
        const wait=t.pi_waits?.find(r=>r.owner===parent);
        const since=wait?.created??t.pi_agent_checkpoints[0].waiting_since;
        proof.expectedDeadline={since,timeoutMs,expected:wait?.deadline??since+timeoutMs,
          source:wait?'pi_waits.deadline':'estimated from legacy waiting_since'};
      }
      const t0=Date.now(), c=counts();
      if(queued) await queue();
      await delay(350);
      proof.waitObservation={from:t0,to:Date.now(),before:c,after:counts()};
      await snapshot('03-waiting');
      if(freezeCut){
        const frozen=await trapAt(proof.children[winner]);
        release(winner);
        await cutAt(frozen);
      } else if(scenario==='C01-live'||scenario==='C03-any'||replaySpawn){
        release('A');
        if(scenario==='C03-any'){
          await check(async()=>proof.requests.some(r=>r.receipt==='wait_any') &&
            (await view(parent)).messages.some(m=>m.tool==='list_agents' && m.running && m.callId==='wait_all'),
            'ANY did not return before ALL began');
          await snapshot('03-any-ready');
        }
        if(gates.B)release('B');
        await check(async()=> (await view(parent)).session.status==='idle' && !now().tables.commands.some(c=>c.state==='queued'),'Live parent did not settle');
        await snapshot('04-live');
      } else if(scenario==='C04-timeout'){
        await check(()=>waitIn('timeout'),'No timeout');
        await check(async()=> (await view(parent)).session.status==='idle','No timeout reply');
        await snapshot('04-expired');
        release('A');
        await check(()=>now().tables.pi_delegations.some(d=>d.entry),'Missing late result');
        await delay(950);
        await check(async()=> (await view(parent)).session.status==='idle','Parent still active');
        await snapshot('05-late');
      } else if(scenario==='C04-stop'||scenario==='C04-steer'){
        if(scenario==='C04-stop'){
          event('stop',{parent});
          await act({type:'stop',id:parent});
        } else await send(roleId.steer,steer,'steer');
        await check(()=>waitIn('cancelled')||waitIn('invalid'),'No wait cancellation');
        release('A');
        await check(()=>now().sessions.every(s=>!['starting','running','waiting'].includes(s.status)),'Still active after cancellation');
        await delay(450);
        await snapshot('04-cancelled');
      }
    }
    if(scenario==='C04-expiry') assert.ok(Date.now()<proof.expectedDeadline.expected);
    if(!freezeCut) await kill();
    if(scenario==='C04-expiry'){
      await delay(Math.max(1,proof.expectedDeadline.expected-Date.now()+120));
      event('deadline-passed-offline',{estimated:proof.expectedDeadline.expected});
    }
    await delay(300);
    const offline=await snapshot('06-offline',true);
    if(freezeCut){
      const ready=offline.receipts.find(r=>r.child===proof.children[winner]);
      assert.equal(ready.phase,'pending');
      assert.ok(ready.entry);
      assert.equal(ready.entry,offline.delegations.find(r=>r.child===ready.child).entry);
      const waitCall=firstOnly?'wait_any':scenario==='C03-incomplete'?'wait_all':'wait_single';
      assert.ok(!offline.transcripts[parent].rows.some(r=>r.call===waitCall&&!r.isError));
    }
  }
  await closeWindow();
  for(const n of [1,2]){
    await open();
    await delay(700);
    if(grant && scenario!=='C03-incomplete' && n===1 && now().tables.pi_waits){
      await check(async()=>proof.requests.some(r=>r.round===1) && (await view(parent)).session.status==='idle',
        'No completed authorized summary',12000).catch(e=>{ proof.recoveryError=e.message; });
    }
    const base=counts();
    for(let i=0;i<4;i++) {
      await page.evaluate(()=>window.friendPi.snapshot());
      await view(parent);
    }
    await inspectResults(n);
    await delay(400);
    const reopened=await snapshot('07-reopen-'+n);
    if(firstOnly&&!observe){
      const group=page.locator('.pi-delegated-group[aria-label="本轮子任务"]').first();
      const text=await group.innerText({timeout:4000});
      assert.match(text,/无需继续\s*1/);
      assert.match(text,/已中断/);
      assert.doesNotMatch(text,/需处理/);
      event('verified-delivery-group',{n,optional:1,attention:0});
    }
    event('read-only-check',{n,before:base,after:counts()});
    assert.equal(reopened.files[marker],undefined);
    assert.equal(reopened.files[source].sha,proof.inputSha);
    await closeWindow();
  }
  assert.equal(proof.appRuns.length,3);
  assert.deepEqual(server.errors,[]);
  assert.deepEqual(proof.errors,[]);
  proof.captured=true;
}
try{
  await run();
}catch(error) {
  proof.failure=String(error.stack||error);
  console.error(proof.failure);
  process.exitCode=1;
  if(parent&&existsSync(dbFile))
    await snapshot('99-error',!!procHandle?.signalCode).catch(e=>event('snapshot-error',{message:e.message}));
}finally{
  for(const g of Object.values(gates)) g.resolve();
  issueWait.resolve();
  await client.close().catch(e=>{proof.closeError=e.message;process.exitCode=1;});
  await server.close();
  proof.finished=Date.now();
  proof.http=recordHttp();
  proof.fixtureErrors=server.errors;
  proof.blocked=server.blocked;
  if(proof.captured) {
    try {
      proof.verification=checkDesktop(proof,dest);
      proof.passed=!observe && proof.verification.failed.length===0;
      if(!observe && !proof.passed) {
        console.error('Candidate invariant failures',proof.verification.failed);
        process.exitCode=1;
      }
    } catch(e) {
      proof.validationError=String(e.stack??e);
      console.error(proof.validationError);
      process.exitCode=1;
    }
  }
  write('result.json',proof);
  console.log(JSON.stringify({scenario,mode:proof.mode,captured:proof.captured,passed:proof.passed,violations:proof.verification?.failed.length,counts:counts(),stages:proof.stages.map(s=>s.tag),dest}));
}
