import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiHost } from '../src/pi/host';
import type { FromWorker, ToWorker } from '../src/pi/wire';

type Commit = Extract<FromWorker, {type:'projectCommit'}>;

test('projectCommit preserves same-stack file authorization and rejects stale, denied or incomplete publications', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'host-reply-')));
  const host = new PiHost(root, '', {
    get: () => ({profiles:[], defaultMode:'steer', permission:'ask', webProvider:'duckduckgo', webConfigured:false}),
    web: () => ({provider:'duckduckgo'}), model: () => {throw Error('no model');},
  },()=>{});
  const live = Reflect.get(host,'live') as Map<string,unknown>;
  t.after(async()=>{ live.clear(); await host.close(); rmSync(root,{recursive:true,force:true}); });
  const session = host.create({kind:'task',taskId:randomUUID()});
  session.status='running';
  const target=join(session.workspace,'existing.txt');
  writeFileSync(target,'untouched');
  let noTerminal=true, permitted=true;
  host.extension = {
    protectProject:()=>true, terminalBlocked:()=>noTerminal, canPublishProject:()=>permitted,
    reviewUsageBinding:()=>({owner:'original',delegationId:'scope',role:'work'}),
  };
  const outgoing:ToWorker[] = [];
  const runner={ready:false,outgoing,protectedProject:session.workspace,userRequestId:'current',
    revision:3,remotes:new Map(),pending:new Map()};
  live.set(session.id,runner);
  const receive=Reflect.get(host,'receive').bind(host);
  function immediate(fields: Partial<Commit>, expected:boolean) {
    const request:Commit={type:'projectCommit',id:randomUUID(),revision:3,changed:true,...fields};
    receive(session,runner,request);
    assert.deepEqual(outgoing.splice(0),[{type:'answer',id:request.id,value:expected}]);
    assert.equal(runner.remotes.size,0);
    assert.equal(host.pending(session.id).length,0);
  }
  immediate({file:true,paths:['existing.txt']},true);
  immediate({paths:['new.txt']},false);
  immediate({file:true,revision:2},false);
  noTerminal=false;
  immediate({paths:['new.txt']},true);
  immediate({paths:['existing.txt']},false);
  immediate({paths:['existing.txt'],review:{operationId:'unbound',
    replacements:[{path:'existing.txt',before:'untouched',after:'other'}]}},false);
  permitted=false;
  immediate({file:true,paths:['existing.txt']},false);
  immediate({paths:['new.txt']},false);
  await Promise.resolve();
  assert.equal(outgoing.length,0);
  assert.equal(readFileSync(target,'utf8'),'untouched');
});

// The transport records process boundaries and admission IDs. No model or user profile.
for (const stopDuringTransition of [false,true]) {
  test('a role change waits for the previous worker and '+
      (stopDuringTransition?'honors stop before reopening':'delivers each input once with fresh permissions'),async t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'host-roles-')));
    const worker=join(root,'role.mjs'), log=join(root,'observations.jsonl');
    writeFileSync(log,'');
    writeFileSync(worker,`
      import { appendFileSync, writeFileSync } from 'node:fs';
      import { randomUUID } from 'node:crypto';
      import { join } from 'node:path';
      const record = (event, extra={}) => appendFileSync(${JSON.stringify(log)},
        JSON.stringify({pid:process.pid,event,...extra})+'\\n');
      record('start');
      process.on('message',cmd=>{
        if (cmd.type==='init') {
          record('init',{ui:cmd.generativeUI,hidden:cmd.disabledTools?.includes('show_ui')??false});
          const piSessionId=cmd.piSessionId??randomUUID();
          const file=cmd.file??join(cmd.dataDir,'test_'+piSessionId+'.jsonl');
          if(!cmd.file)writeFileSync(file,JSON.stringify({type:'session',id:piSessionId,cwd:cmd.workspace})+'\\n');
          process.send({type:'ready',inputReceipts:true,effectReceipts:true,file,piSessionId,messages:[],tools:['read']});
        } else if(cmd.type==='send'){
          record('send',{id:cmd.id});
          process.send({type:'started'});
          process.send({type:'ack',id:cmd.id,inputOperation:cmd.inputOperation,inputRevision:cmd.inputRevision,
            status:'consumed',entryId:randomUUID()});
          process.send({type:'settled',aborted:false});
        } else if(cmd.type==='close')setTimeout(()=>{record('exit');process.exit(0);},80);
      });
    `);
    const host=new PiHost(root,worker,{
      get:()=>({profiles:[{id:'f',active:true,model:'fixture',baseUrl:'',locked:false}],
        permission:'ask',defaultMode:'steer',webConfigured:false,webProvider:'duckduckgo',desktop:{generativeUI:true}}),
      model:()=>({model:'fixture',apiKey:'synthetic',baseUrl:'http://127.0.0.1:1/v1'}),
      web:()=>({provider:'duckduckgo'}),
    },()=>{});
    t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true});});
    const s=host.create({kind:'task',taskId:randomUUID()});
    host.extension.managed=job=>!job.takeover;
    const send=(key:string)=>host.send({type:'send',id:s.id,text:'test',requestId:key});
    const until=async (predicate:()=>boolean) => {
      for(let i=0;i<400;i++) {
        if(predicate())return;
        await new Promise(r=>setTimeout(r,15));
      }
      throw Error('worker did not settle: '+s.status+' '+s.error);
    };
    const observations=()=>readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const first=randomUUID(),second=randomUUID(),third=randomUUID();
    send(first);
    await until(()=>s.status==='idle');
    s.takeover=true;
    host.catalog.save(s);
    assert.equal(send(second),second);
    assert.equal(host.waitWorker(s.id),undefined);
    assert.equal(send(second),second);
    if(stopDuringTransition){
      host.stop(s.id);
      await until(()=>observations().some(row=>row.event==='exit')&&!host.pluginBusy(s.id));
      assert.deepEqual(observations().map(row=>row.event),['start','init','send','exit']);
      assert.equal(s.status,'interrupted');
      return;
    }
    await until(()=>s.status==='idle');
    s.takeover=false;
    host.catalog.save(s);
    assert.equal(send(third),third);
    await until(()=>s.status==='idle');
    const rows=observations();
    assert.deepEqual(rows.map(row=>row.event),['start','init','send','exit','start','init','send','exit','start','init','send']);
    assert.equal(new Set(rows.map(row=>row.pid)).size,3);
    assert.deepEqual(rows.filter(r=>r.event==='init').map(r=>[r.ui,r.hidden]),[[false,true],[true,false],[false,true]]);
    assert.deepEqual(rows.filter(r=>r.event==='send').map(r=>r.id),[first,second,third]);
    assert.deepEqual(host.catalog.queue(s.id),[]);
  });
}
