// Development regression. Run one or more scenarios on an already built, read-only
// worktree. Synthetic workspace, local provider, no installed or signed executable.
// FRIEND_PI_TEST_OUTPUT=<fresh dir> node test/pi-durable-wait-fences.mjs --build-root <tree> [--case name[,name]]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync,
  realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { armWaitCut } from './pi-durable-wait-cut.mjs';
import { deferred, eventually, fixture, isolatedApp, repo, textOf, tool, toolNames,
  userTexts } from './pi-desktop-fixture.mjs';

const {values}=parseArgs({options:{'build-root':{type:'string'}, case:{type:'string'}}});
const scenarios=['control','queue','file-inode','folder-inode','changed-bytes','revoke','stale-epoch',
  'changed-queue','queue-steer','expire','claim-control','claim-revoke','claim-file','claim-expire','claim-kill',
  'sent-kill','ack-lost','response-lost'];
const selected=values.case?.split(',')??scenarios;
assert.ok(selected.length && selected.every(k=>scenarios.includes(k)));
assert.ok(!process.env.FRIEND_TEST_CANDIDATE && process.env.FRIEND_PI_TEST_OUTPUT);
assert.ok(values['build-root'] && isAbsolute(values['build-root']));
const root=realpathSync(values['build-root']);
assert.ok(!root.includes('.app/') && !root.startsWith('/Applications/'));
const outputPath=resolve(process.env.FRIEND_PI_TEST_OUTPUT);
assert.ok(outputPath!==root && (!outputPath.startsWith(root+sep) || root===repo));
mkdirSync(outputPath,{recursive:true});
const out=realpathSync(outputPath);
assert.ok(out!==root && (!out.startsWith(root+sep) || root===repo));
assert.equal(selected.length,new Set(selected).size);
assert.ok(selected.every(k=>!existsSync(join(out,k))),'Use a fresh output directory');
const dist=join(root,'dist-pi'), main=join(dist,'main.cjs');
const sha=x=>createHash('sha256').update(x).digest('hex');
const hash=f=>sha(readFileSync(f));
const read=f=>JSON.parse(readFileSync(f,'utf8'));
const records=f=>readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));
const build=read(join(dist,'build-info.json'));
function verifyBuild() {
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-C',root,...args],{encoding:'utf8'}).trim();
  assert.equal(build.productName,'Friend');
  assert.equal(git('rev-parse','HEAD'),build.commit);
  assert.equal(hash(join(root,'package-lock.json')),build.lockSha256);
  assert.equal(hash(join(root,'test/pi-desktop-fixture.mjs')),hash(join(repo,'test/pi-desktop-fixture.mjs')));
  for(const [files,dir] of [[build.sources,root],[build.files,dist]]) for(const [p,h] of Object.entries(files)) {
    assert.ok(realpathSync(join(dir,p)).startsWith(dir+sep));
    assert.equal(hash(join(dir,p)),h,p);
  }
  return {root,base:build.commit,dirty:build.dirty,source:build.sourceSha256,
    manifest:hash(join(dist,'build-info.json')),sourceCount:Object.keys(build.sources).length,
    outputCount:Object.keys(build.files).length,lock:build.lockSha256,
    main:hash(main),worker:hash(join(dist,'worker.mjs')),driver:hash(import.meta.filename),
    helper:hash(join(repo,'test/pi-durable-wait-cut.mjs')),fixture:hash(join(repo,'test/pi-desktop-fixture.mjs'))};
}
const binding=verifyBuild();
const write=(path,o)=>writeFileSync(path,JSON.stringify(o,null,2)+'\n',{flag:'wx',mode:0o600});
const sample='sample.txt', sampleBytes='Local source CODE_GROVE_7842\n';
const prompt='请用一个只读子任务核对样本，最后汇总核对码。';
const delegate='只读 sample.txt，核实并返回核对码。';
const reply='核对码 CODE_GROVE_7842';
const summary='只读汇总 CODE_GROVE_7842。';
const pending=['保留原编号 FIRST_928。','保留原编号 SECOND_472。'];
const steer='停止原汇总，后续只看 STEER_673。';
const modesWithClaim=['claim-control','claim-revoke','claim-file','claim-expire','claim-kill','sent-kill','ack-lost'];
const modesWithSecondCrash=['claim-kill','sent-kill','ack-lost','response-lost'];
const modesWithQueue=['queue','changed-queue','queue-steer'];
const timeoutFor=key=>key==='expire'?3500:key==='claim-expire'?6000:90000;

function identity(file) {
  const stat=statSync(file,{bigint:true});
  return {dev:String(stat.dev),ino:String(stat.ino),birth:String(stat.birthtimeNs),
    sha:stat.isFile()?hash(file):undefined};
}

// Serialized into the private test profile on recovery boot only. The boot
// wrapper does not modify the build. It may revoke one synthetic grant,
// replace a synthetic file, delay to a deadline, or stop its own test PID.
function recoveryBootstrap(opts) {
  const {app}=require('electron');
  const fs=require('node:fs');
  const {DatabaseSync}=require('node:sqlite');
  const {ChildProcess}=require('node:child_process');
  if(app.isPackaged || process.env.FRIEND_ISOLATED_TEST!=='1' ||
    process.env.FRIEND_PI_DATA_DIR!==opts.data || !process.argv.includes('--friend-hidden-test') ||
    fs.realpathSync(process.execPath)!==opts.exe || process.ppid!==opts.parentPid ||
    !process.argv.includes(opts.wrapper)) throw Error('Recovery interception guard refused');
  const mark=(stage,row={})=>fs.appendFileSync(opts.log,JSON.stringify({stage,at:Date.now(),pid:process.pid,...row})+'\n');
  mark('start',{entry:opts.entry,exe:process.execPath});
  let claim,post;
  const stop=stage=>{
    mark('self-kill',{reason:stage,delivery:claim.id});
    process.kill(process.pid,'SIGKILL');
  };
  const exec=DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec=function(sql,...args){
    const value=exec.call(this,sql,...args);
    if(claim || this.isTransaction || !/^\s*COMMIT\b/i.test(sql) ||
      !this.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_waits'").get()) return value;
    const row=this.prepare(`SELECT w.delivery AS id,w.id AS wait_id,w.claim_epoch,h.phase,r.phase AS receipt,
        s.pid FROM pi_waits w JOIN pi_input_handoffs h ON h.sid=w.owner AND h.request_id=w.delivery
        JOIN pi_child_receipts r ON r.owner=w.owner AND r.delivery=w.delivery
        JOIN pi_execution_lifecycle s ON s.epoch=w.claim_epoch AND s.id=1
        WHERE w.owner=? AND w.turn=? AND w.id=? AND w.admission='claimed'`).get(opts.owner,opts.turn,opts.wait);
    if(!row) return value;
    if(row.pid!==process.pid || row.phase!=='admitted' || row.receipt!=='reserved') throw Error('Unexpected claim');
    claim=row;
    mark('claim-committed',row);
    if(opts.key==='claim-kill') stop('after-claim-before-post');
    if(opts.key==='claim-expire'){
      const ms=opts.deadline-Date.now()+150;
      if(ms<=150 || ms>6200) throw Error('No bounded claim deadline');
      mark('stall-until-deadline',{ms,deadline:opts.deadline});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
      mark('deadline-passed',{deadline:opts.deadline});
    }
    if(opts.key==='claim-file'){
      const file=fs.realpathSync(opts.sample);
      const expected=fs.readFileSync(file);
      if(!file.startsWith(opts.data+'/') || file!==opts.sample || expected.toString()!==opts.bytes)
        throw Error('Synthetic sample guard refused');
      const before=String(fs.statSync(file,{bigint:true}).ino);
      const original=file+'.before-claim';
      if(fs.existsSync(original))throw Error('Old sample already exists');
      fs.renameSync(file,original);
      fs.writeFileSync(file,expected,{flag:'wx'});
      mark('claim-replaced-file',{before,after:String(fs.statSync(file,{bigint:true}).ino)});
    }
    if(opts.key==='claim-revoke') {
      const changed=this.prepare('UPDATE pi_wait_grants SET revoked=1 WHERE owner=? AND turn=? AND revoked=0')
        .run(opts.owner,opts.turn).changes;
      mark('revoke',{changed});
    }
    return value;
  };
  // Node installs IPC send on the instance as part of spawn(). Bind only the
  // matching Pi worker and leave all other child processes untouched.
  const spawn=ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn=function(...args) {
    const result=spawn.apply(this,args);
    if(!this.spawnargs?.includes(opts.worker) || typeof this.send!=='function')return result;
    mark('worker',{worker:this.pid});
    const {send,emit}=this;
    this.send=function(cmd,...rest) {
      if(claim && cmd?.type==='send' && cmd.durableWait===opts.wait && cmd.id===claim.id &&
        cmd.internal && cmd.childReport) {
        post=this;
        mark('before-ipc',{worker:this.pid,delivery:cmd.id});
        if(opts.key==='sent-kill') stop('dispatch-committed-before-child-send');
      }
      return send.call(this,cmd,...rest);
    };
    this.emit=function(event,msg,...rest) {
      if(post===this && event==='message' && msg?.type==='ack' && msg.status==='consumed' && msg.id===claim.id) {
        mark('pi-ack-before-host',{delivery:msg.id,entry:msg.entryId,worker:this.pid});
        if(opts.key==='ack-lost') stop('worker-ack-before-host-receive');
      }
      return emit.call(this,event,msg,...rest);
    };
    return result;
  };
  require(opts.entry);
}

async function run(key) {
  const dir=join(out,key);
  mkdirSync(dir,{mode:0o700});
  process.env.TMPDIR=dir;
  delete process.env.FRIEND_PI_TEST_KEEP_PROFILE;
  const turn=randomUUID(),qids=pending.map(()=>randomUUID());
  const p={key,binding,turn,qids,at:Date.now(),stages:[],requests:[],boots:[],errors:[],
    passed:false,hit:false,synthetic:true,claimHook:modesWithClaim.includes(key),doubleKill:modesWithSecondCrash.includes(key)};
  const log=(event,data={})=>appendFileSync(join(dir,'timeline.jsonl'),JSON.stringify({at:Date.now(),event,...data})+'\n');
  const gate=deferred(), complete=deferred(), holdSteer=deferred();
  let round=0,owner,child,workspace,app,page,proc,wait;
  const server=await fixture((body,index)=>{
    const users=userTexts(body),last=body.messages.at(-1);
    const receipt=last.role==='tool'?last.tool_call_id:undefined;
    const isChild=users[0]===delegate;
    const call={index,at:Date.now(),round,child:isChild,receipt,
      model:body.model,tools:toolNames(body),roles:body.messages.map(m=>m.role),
      hasOldInputs:pending.some(t=>JSON.stringify(body.messages).includes(t)),
      hasOldControl:JSON.stringify(body.messages).includes(steer),originals:users.filter(t=>t===prompt).length,
      markers:JSON.stringify(body.messages).includes('CODE_GROVE_7842'),sha:sha(JSON.stringify(body))};
    p.requests.push(call); log('http',call);
    if(round>0) {
      call.projected=users.length===2 && users[0]===prompt && users[1].includes(reply) &&
        users[1].includes(child) && !body.messages.some(m=>m.role==='assistant'||m.role==='tool'||m.tool_calls?.length);
      if(key==='response-lost'||key==='ack-lost') return {prefix:'PARTIAL_FENCE_318',content:summary,hold:complete.promise};
      return summary;
    }
    if(isChild) {
      if(!receipt) return tool('read',{path:sample},'read_sample');
      assert.equal(receipt,'read_sample');
      assert.ok(textOf(last).includes('CODE_GROVE_7842'));
      return {content:reply,hold:gate.promise};
    }
    if(users.includes(steer)) return {content:'已收到改向。',hold:holdSteer.promise};
    if(index===0) return tool('spawn_agent',{title:'只读复查',prompt:delegate,readFiles:[sample]},'spawn_A');
    if(receipt==='spawn_A'){
      child=p.child=JSON.parse(textOf(last)).id;
      assert.ok(child);
      return tool('wait_agent',{id:child,timeoutMs:timeoutFor(key)},'wait_single');
    }
    p.errors.push('Unexpected pre-cut request, index '+index);
    return '测试异常，停止继续派工。';
  });
  const client=await isolatedApp(server,undefined,{hidden:true,profileName:'wait-fences-'+key});
  const file=join(client.data,'friend-pi.sqlite');
  const hookLog=join(dir,'boot-hook.jsonl');
  const hook=()=>existsSync(hookLog)?records(hookLog):[];
  const counts=()=>Object.fromEntries(['requests','titles','reviews','visualReviews','suggestions'].map(kind=>[kind,server[kind].length]));
  const check=(predicate,label,ms=18000)=>eventually(async()=>{
    if(server.errors.length) throw Error(server.errors.join(' / '));
    return predicate();
  },label,ms);
  const act=a=>page.evaluate(x=>window.friendPi.act(x),a);
  const view=()=>page.evaluate(id=>window.friendPi.view(id),owner);
  const readDB=fn=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {db.exec('PRAGMA busy_timeout=3000;PRAGMA query_only=ON');return fn(db);}
    finally {db.close();}
  };
  const waitRow=()=>readDB(db=>db.prepare('SELECT * FROM pi_waits WHERE owner=? AND turn=?').get(owner,turn));
  const authorityDigest=()=>readDB(db=>sha(JSON.stringify(
    ['pi_waits','pi_wait_grants','pi_wait_targets','pi_child_receipts','pi_input_handoffs','pi_delegations',
      'commands','assistant_events'].map(table=>db.prepare('SELECT * FROM '+table).all()))));
  async function access(){
    const input={id:owner,waitId:wait.id,child,request:p.firstCut.trap.row.id};
    const digestBefore=authorityDigest(),countsBefore=counts();
    const fetchResult=arg=>page.evaluate(async arg=>{
      try {return {ok:true,result:await window.friendPi.waitResult(arg)};}
      catch(e){return {ok:false,error:String(e.message).slice(0,250)};}
    },arg);
    const seen=[];
    for(let n=0;n<4;n++){
      await view();
      await page.evaluate(()=>window.friendPi.snapshot());
      seen.push(await fetchResult(input));
    }
    const wrong=await fetchResult({...input,request:randomUUID()});
    await delay(450);
    return {seen,wrong,digestBefore,digestAfter:authorityDigest(),countsBefore};
  }
  async function snap(tag,online=false,accessed){
    const folder=join(dir,tag);
    mkdirSync(folder);
    const db=new DatabaseSync(file,{readOnly:true});
    const dest=join(folder,'state.sqlite');
    try {await backup(db,dest);}finally{db.close();}
    const snapDB=new DatabaseSync(dest,{readOnly:true});
    const tables={};
    try {
      assert.equal(snapDB.prepare('PRAGMA quick_check').get().quick_check,'ok');
      for(const row of snapDB.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()){
        const name=row.name;
        if(!/^(?:pi_wait[a-z0-9_]*|pi_spawn_ledger|pi_input_handoffs|pi_agent_checkpoints|pi_child_receipts|pi_delegations|pi_execution_lifecycle|pi_child_reports|pi_tool_effects|pi_personal_delivery_reports|assistant_events|commands|decisions|external_calls)$/.test(name))continue;
        tables[name]=snapDB.prepare('SELECT * FROM '+name).all();
      }
      tables.sessions=snapDB.prepare('SELECT data FROM sessions').all().map(r=>JSON.parse(r.data))
        .filter(s=>s.id===owner||s.parentId===owner);
    } finally {snapDB.close();}
    write(join(folder,'db.json'),tables);
    copyFileSync(join(workspace,sample),join(folder,sample));
    const m={tag,at:Date.now(),round,counts:counts(),directory:identity(workspace),input:identity(join(workspace,sample)),
      waiting:tables.pi_waits[0],grant:tables.pi_wait_grants[0],targets:tables.pi_wait_targets,
      receipt:tables.pi_child_receipts[0],handoffs:tables.pi_input_handoffs,events:tables.assistant_events,
      linked:tables.pi_delegations,commandStates:tables.commands.map(c=>[c.sid,c.id,c.state]),
      lifecycle:tables.pi_execution_lifecycle[0],transcripts:{},queue:[]};
    for(const s of tables.sessions){
      if(!s.file)continue;
      assert.ok(realpathSync(s.file).startsWith(client.data+sep));
      const copy=join(folder,s.id+'.jsonl');
      copyFileSync(s.file,copy);
      const lines=records(copy);
      assert.equal(lines[0].id,s.piSessionId);
      const entries=new Map(lines.slice(1).map(r=>[r.id,r]));
      const branch=[];
      for(let r=lines.at(-1);r?.type!=='session';){
        assert.ok(r && branch.length<entries.size);
        branch.unshift(r);
        if(!r.parentId)break;
        r=entries.get(r.parentId);
      }
      m.transcripts[s.id]={sha:hash(copy),status:s.status,
        userEntries:branch.filter(r=>r.message?.role==='user').map(r=>r.message.forestInput?.requestId),
        reports:branch.filter(r=>r.customType==='forest_child_report').map(r=>[r.details,r.id,r.display]),
        finished:branch.filter(r=>r.message?.role==='assistant'&&r.message.stopReason==='stop').map(r=>[r.id,JSON.stringify(r.message.content).includes(summary)]),
        successfulWaits:branch.filter(r=>r.message?.toolName==='wait_agent'&&!r.message.isError).length};
    }
    assert.equal(hash(join(folder,sample)),m.input.sha);
    if(online){
      const v=await view();
      m.queue=v.queue.map(q=>[q.id,q.status]);
      m.status=v.session.status;
      m.display=v.waitStatus;
      write(join(folder,'owner.view.json'),v);
      await page.screenshot({path:join(folder,'window.png'),scale:'css',animations:'disabled'});
    }
    if(accessed){
      m.access=accessed;
      m.readOnly=JSON.stringify(accessed.countsBefore)===JSON.stringify(m.counts) && accessed.digestBefore===accessed.digestAfter;
    }
    write(join(folder,'summary.json'),m);
    p.stages.push(m);
    log('snapshot',{tag,state:m.waiting?.state,admission:m.waiting?.admission,counts:m.counts});
    return m;
  }
  async function boot(number){
    round=number;
    let entry=main;
    if(p.claimHook && round===1){
      entry=join(dir,'recovery.cjs');
      const opts={owner,turn,key,wait:wait.id,data:client.data,exe:p.boots[0].exe,
        sample:join(workspace,sample),bytes:sampleBytes,deadline:wait.deadline,
        parentPid:process.pid,wrapper:entry,log:hookLog,worker:join(dist,'worker.mjs'),entry:main};
      writeFileSync(entry,'('+recoveryBootstrap.toString()+')('+JSON.stringify(opts)+');\n',{flag:'wx'});
    }
    log('launch',{round,entry});
    const cut=round===1&&['claim-kill','sent-kill','ack-lost'].includes(key);
    try {
      ({app,page}=await client.launch(entry));
      proc=app.process();
      const identity=await app.evaluate(({app,BrowserWindow})=>({pid:process.pid,exe:process.execPath,
        data:app.getPath('userData'),packaged:app.isPackaged,hidden:BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused())}));
      assert.equal(identity.pid,proc.pid);
      assert.ok(identity.hidden&&!identity.packaged);
      assert.equal(identity.data,client.data);
      assert.ok(realpathSync(identity.exe).startsWith(join(repo,'node_modules','electron')+sep));
      p.boots.push({...identity,round,entry});
      if(cut) await check(()=>proc.signalCode==='SIGKILL','Second cut did not fire',7000);
      else await page.getByRole('button',{name:'新建会话',exact:true}).first().waitFor();
    } catch(e) {
      if(!cut || !hook().some(r=>r.stage==='self-kill'))throw e;
      log('startup-disconnected',{reason:String(e.message).slice(0,220)});
    }
    if(cut){
      const fired=hook().find(r=>r.stage==='self-kill');
      assert.ok(fired && fired.pid!==p.boots[0].pid);
      if(!p.boots.some(v=>v.pid===fired.pid))p.boots.push({pid:fired.pid,round,entry,earlyKill:true});
      await check(()=>{
        try{process.kill(fired.pid,0);return false;} catch(e) { return e.code==='ESRCH'; }
      },'Cut process still alive');
      await delay(400);
      const m=await snap('04-second-cut');
      assert.equal(m.lifecycle.pid,fired.pid);
      assert.equal(m.waiting.delivery,fired.delivery);
      p.secondCut=fired;
      return false;
    }
    return true;
  }
  async function close(){
    const killed=!!p.secondCut&&round===1 || proc?.signalCode==='SIGKILL';
    await client.closeWindow().catch(e=>{if(!killed)throw e;});
    app=page=proc=undefined;
  }
  async function kill(reason) {
    const childProc=proc;
    assert.ok(childProc && !childProc.signalCode && childProc.exitCode===null);
    assert.equal(childProc.pid,p.boots.at(-1).pid);
    const stopped=once(childProc,'exit');
    assert.ok(childProc.kill('SIGKILL'));
    const [code,signal]=await stopped;
    assert.equal(signal,'SIGKILL');
    log('killed',{code,signal,reason,pid:childProc.pid});
  }
  function injectOffline() {
    assert.ok(!proc && realpathSync(workspace).startsWith(client.data+sep));
    const path=join(workspace,sample);
    const before={file:identity(path),dir:identity(workspace)};
    if(key==='file-inode'){
      renameSync(path,join(dir,'original-file.txt'));
      writeFileSync(path,sampleBytes,{flag:'wx'});
      assert.notEqual(before.file.ino,identity(path).ino);
    } else if(key==='changed-bytes'){
      copyFileSync(path,join(dir,'original-file.txt'));
      writeFileSync(path,'Local source CODE_MAPLE_4166\n',{flag:'r+'});
      assert.equal(before.file.ino,identity(path).ino);
      assert.notEqual(before.file.sha,identity(path).sha);
    } else if(key==='folder-inode'){
      const old=join(dir,'original-workspace');
      renameSync(workspace,old);
      mkdirSync(workspace);
      renameSync(join(old,sample),path);
      assert.notEqual(before.dir.ino,identity(workspace).ino);
      assert.equal(before.file.ino,identity(path).ino);
    } else if(['revoke','stale-epoch','changed-queue'].includes(key)){
      const db=new DatabaseSync(file);
      try{
        let changed;
        if(key==='changed-queue'){
          const old=JSON.parse(db.prepare("SELECT payload FROM commands WHERE sid=? AND id=? AND state='queued'").get(owner,qids[0]).payload);
          changed=db.prepare("UPDATE commands SET payload=? WHERE sid=? AND id=? AND state='queued'").run(
            JSON.stringify({...old,text:'changed outside original queue binding'}),owner,qids[0]).changes;
        } else if(key==='stale-epoch')
          changed=db.prepare('UPDATE pi_wait_grants SET epoch=? WHERE owner=? AND turn=? AND epoch=?').run(randomUUID(),owner,turn,wait.epoch).changes;
        else changed=db.prepare('UPDATE pi_wait_grants SET revoked=1 WHERE owner=? AND turn=? AND revoked=0').run(owner,turn).changes;
        assert.equal(changed,1);
      }finally{db.close();}
    }
    p.injection={key,before,after:{file:identity(path),dir:identity(workspace)}};
    if(key!=='changed-bytes')assert.equal(p.injection.after.file.sha,before.file.sha);
    log('offline-setup',p.injection);
  }
  async function exercise(){
    await boot(0);
    owner=p.owner=(await act({type:'new',title:'只读等待 '+key})).id;
    workspace=(await view()).session.workspace;
    assert.ok(realpathSync(workspace).startsWith(client.data+sep));
    writeFileSync(join(workspace,sample),sampleBytes,{flag:'wx'});
    await page.locator('[data-session-id="'+owner+'"] button').first().click();
    await act({type:'send',id:owner,text:prompt,mode:'followUp',requestId:turn,waitSummary:true});
    await check(()=>child && waitRow()?.state==='waiting' && p.requests.some(r=>r.receipt==='read_sample'),'No real child read and registered waiter');
    wait=waitRow();
    if(modesWithQueue.includes(key))for(const [i,text] of pending.entries())
      await act({type:'send',id:owner,text,mode:'followUp',requestId:qids[i]});
    const start=await snap('01-wait',true);
    assert.equal(wait.authorized,1,'No actual grant at the cutoff');
    assert.equal(start.grant.revoked,0);
    if(key==='queue-steer'){
      await act({type:'send',id:owner,text:steer,mode:'steer',requestId:randomUUID()});
      await check(()=>['invalid','cancelled'].includes(waitRow()?.state),'Steer did not close old wait');
      await snap('01-steered',true);
    }
    const frozen=await armWaitCut(app,{parent:owner,data:client.data,scenario:key,dest:dir,child,check});
    gate.resolve();
    const cut=await frozen();
    p.firstCut=cut;
    log('frozen-kill',cut);
    await delay(450);
    await close();
    const offline=await snap('02-frozen');
    assert.equal(offline.lifecycle.pid,p.boots[0].pid);
    assert.equal(offline.receipt.phase,'pending');
    assert.ok(offline.linked[0].entry && offline.linked[0].entry===offline.receipt.entry);
    assert.equal(offline.transcripts[owner].successfulWaits,0);
    assert.ok(offline.at<wait.deadline,'Deadline passed before offline injection');
    injectOffline();
    if(key==='expire')await delay(Math.max(1,wait.deadline-Date.now()+160));
    await snap('03-before-recovery');
    const normalRecovery=['control','queue','claim-control'].includes(key);
    for(let i=1;i<=(p.doubleKill?3:2);i++) {
      const launched=await boot(i);
      if(!launched){await close();continue;}
      if(i===1 && key==='response-lost') {
        await check(()=>p.requests.some(r=>r.round===1) && waitRow()?.admission==='received','Missing real provider request or Pi receipt');
        await check(async()=>JSON.stringify(await view()).includes('PARTIAL_FENCE_318'),'No partial response arrived');
        const partial=await snap('04-inflight',true);
        assert.equal(partial.transcripts[owner].reports.length,1);
        await kill('after-pi-receipt-partial-response');
        p.secondCut={reason:'after-pi-receipt-partial-response',pid:proc.pid,delivery:partial.waiting.delivery};
        await delay(450);
        await snap('04-second-cut');
        await close();
        continue;
      }
      if(normalRecovery && i===1)
        await check(async()=> p.requests.some(r=>r.round===1) && (await view()).session.status==='idle',
          'Positive control did not complete',9000).catch(e=>p.errors.push(e.message));
      await delay(850);
      await snap('05-reopen-'+i,true,await access());
      await close();
    }
    p.hook=hook();
    const reopens=p.stages.filter(s=>s.tag.startsWith('05-reopen-'));
    const last=reopens.at(-1);
    const extra=p.requests.filter(r=>r.round>0);
    const checks={};
    const inspect=(name,predicate)=>{checks[name]=!!predicate;};
    if(p.claimHook)assert.ok(p.hook.some(x=>x.stage==='claim-committed'),'Recovery claim hook not reached');
    if(p.doubleKill)assert.ok(p.secondCut,'Second SIGKILL not observed');
    if(['claim-control','sent-kill','ack-lost'].includes(key)) {
      const ipc=p.hook.filter(x=>x.stage==='before-ipc');
      assert.equal(ipc.length,1,'No unique IPC send boundary');
      assert.equal(ipc[0].delivery,last.waiting.delivery);
      if(key!=='sent-kill') {
        const acks=p.hook.filter(x=>x.stage==='pi-ack-before-host');
        assert.equal(acks.length,1,'No unique Pi ack');
        assert.equal(acks[0].delivery,ipc[0].delivery);
        assert.equal(acks[0].worker,ipc[0].worker);
        assert.ok(acks[0].entry);
      }
    }
    if(key==='claim-revoke')assert.ok(p.hook.some(x=>x.stage==='revoke'&&x.changed===1),'No exact post-claim revocation');
    if(key==='expire')assert.ok(p.stages.find(s=>s.tag==='03-before-recovery').at>wait.deadline);
    const replacement=p.hook.find(x=>x.stage==='claim-replaced-file');
    if(key==='claim-file') {
      assert.equal(replacement.before,p.injection.after.file.ino);
      assert.notEqual(replacement.after,replacement.before);
    }
    if(key==='claim-expire'){
      assert.ok(p.hook.some(x=>x.stage==='claim-committed'&&x.at<wait.deadline));
      assert.ok(p.hook.some(x=>x.stage==='deadline-passed'&&x.at>wait.deadline));
    }
    p.hit=true;
    if(p.claimHook) {
      const expected=['claim-control','ack-lost'].includes(key)?'received':'held';
      inspect('stable-claim-outcome',reopens.every(s=>s.waiting.admission===expected));
    }
    if(p.doubleKill) {
      const cut2=p.stages.find(s=>s.tag==='04-second-cut');
      const expected={ 'claim-kill':'claimed', 'sent-kill':'sent','ack-lost':'sent','response-lost':'received' }[key];
      inspect('second-cut-admission',cut2.waiting.admission===expected && cut2.waiting.delivery===last.waiting.delivery);
      inspect('second-cut-branch',cut2.transcripts[owner].reports.length===(['ack-lost','response-lost'].includes(key)?1:0));
      if(key==='ack-lost')inspect('pi-before-host',!cut2.receipt.parent_entry &&
        cut2.transcripts[owner].reports[0]?.[1]===p.hook.find(x=>x.stage==='pi-ack-before-host').entry);
    }
    inspect('two-full-reopens',reopens.length===2 && reopens.every(x=>x.readOnly));
    inspect('readability-matches-scope',reopens.every(s=>s.access.seen.every(r=>
      key==='folder-inode'?!r.ok && !s.display?.length:r.ok && r.result?.text===reply && r.result.status==='idle' &&
        s.display?.[0]?.targets?.[0]?.readable)));
    inspect('no-mismatched-request',reopens.every(s=>!s.access.wrong.ok));
    inspect('observed-input-stable',reopens.every(s=>s.input.sha===p.injection.after.file.sha &&
      s.input.ino===(replacement?.after??p.injection.after.file.ino) && s.directory.ino===p.injection.after.dir.ino));
    inspect('same-wait',reopens.every(s=>s.waiting?.id===wait.id && s.waiting.deadline===wait.deadline));
    inspect('no-child-replay',p.requests.filter(r=>r.child).length===2 &&
      reopens.every(s=>s.linked.length===1 && s.linked[0].entry===offline.linked[0].entry &&
        s.commandStates.filter(c=>c[0]===child).length===1));
    inspect('no-other-provider-calls',Object.keys(last.counts).filter(k=>k!=='requests').every(k=>last.counts[k]===offline.counts[k]));
    inspect('restricted-context',extra.every(r=>!r.child && !r.tools.length && r.projected && r.originals===1 &&
      !r.hasOldInputs&&!r.hasOldControl&&r.markers));
    inspect('no-late-wake',extra.every(r=>r.round===1) && (key==='ack-lost'?extra.length<=1:
      extra.length===(normalRecovery||key==='response-lost'?1:0)));
    inspect('no-duplicate-pi-receipt',last.transcripts[owner].reports.length<=1 && last.events.length<=1 &&
      reopens[0].transcripts[owner].reports.length===last.transcripts[owner].reports.length);
    if(normalRecovery||key==='response-lost'||key==='ack-lost'){
      const event=last.transcripts[owner].reports[0];
      inspect('pi-entry-and-delivery',last.waiting.admission==='received' && event &&
        event[0]===last.waiting.delivery && event[1]===last.receipt.parent_entry && event[2]===false &&
        last.events[0]?.entry_id===event[1] && last.handoffs.some(h=>h.entry_id===event[1]&&h.phase==='received'));
    }else {
      inspect('no-false-receipt',!last.receipt.parent_entry && !last.transcripts[owner].reports.length);
    }
    inspect('one-or-zero-final-answers',last.transcripts[owner].finished.length===(normalRecovery?1:0) &&
      last.transcripts[owner].finished.every(r=>r[1]));
    if(modesWithQueue.includes(key)) inspect('queue-ids-retained',reopens.every(s=>
      JSON.stringify(s.queue)===JSON.stringify(qids.map(id=>[id,'uncertain']))));
    if(key==='expire')inspect('closed-at-deadline',last.waiting.state==='timeout');
    if(key==='queue-steer')inspect('steer-revoked',last.grant.revoked===1 && ['invalid','cancelled'].includes(last.waiting.state));
    if(['claim-file','claim-expire'].includes(key))inspect('blocked-before-ipc',!p.hook.some(r=>r.stage==='before-ipc'));
    if(key==='claim-revoke')inspect('revoked-before-ipc',!p.hook.some(r=>r.stage==='before-ipc') && last.grant.revoked===1);
    inspect('terminal-after-reopen',!['offered','claimed','sent'].includes(last.waiting.admission));
    inspect('no-harness-errors',!p.errors.length && !server.errors.length && !server.blocked.length);
    p.checks=checks;
    p.failures=Object.keys(checks).filter(k=>!checks[k]);
    p.passed=!p.failures.length;
  }
  try { await exercise(); }
  catch(e){
    p.failure=String(e.stack??e);
    if(owner&&existsSync(file))await snap('99-error').catch(err=>p.errors.push(err.message));
  } finally {
    gate.resolve();complete.resolve();holdSteer.resolve();
    await client.close().catch(e=>{p.passed=false;p.errors.push(e.message);});
    await server.close();
    p.hook=hook();p.counts=counts();p.end=Date.now();
    p.errors.push(...server.errors);
    if(p.errors.length || p.counts.requests!==p.requests.length ||
      (p.passed && JSON.stringify(p.counts)!==JSON.stringify(p.stages.at(-1).counts)))p.passed=false;
    p.transport=server.requests.map(({receivedAt,finishedAt,abortedAt,body})=>
      ({receivedAt,finishedAt,abortedAt,sha:sha(JSON.stringify(body))}));
    write(join(dir,'result.json'),p);
    const last=p.stages.at(-1);
    console.log(JSON.stringify({key,hit:p.hit,passed:p.passed,admission:last?.waiting?.admission,state:last?.waiting?.state,
      recoveryHTTP:p.requests.filter(r=>r.round>0).length,failures:p.failures,error:p.failure?.slice(0,250)}));
  }
  return p.passed;
}

for (const key of selected) if(!await run(key))process.exitCode=1;
assert.deepEqual(verifyBuild(),binding);
