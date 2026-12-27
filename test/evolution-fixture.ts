import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { Assignment } from '../src/pi/manager';
import type { Action, Message } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';

type Input = Extract<ToWorker,{type:'send'}>;
type Send = Extract<Action,{type:'send'}>;
const brief = {title:'查验入库',topic:'秋季仓储',goal:'读取 stock.csv 汇总，保存到 total.txt。',outputPaths:['total.txt']};

// Use the real catalog, scoped decision registry, manager, Pi admission and
// consumption paths. Only the subprocess boundary is replaced.
export function fixture(t:TestContext, temporary = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(),'friend-evolution-')));
  const workspace = join(base,'ledger');
  mkdirSync(workspace);
  const host = new PiHost(join(base,'profile'),'',{
    get:()=>({profiles:[{id:'stub',model:'stub',baseUrl:'',active:true,locked:false}],
      permission:'ask',defaultMode:'steer',webConfigured:false,webProvider:'duckduckgo'}),
    model:()=>{throw Error('Unexpected model call');},web:()=>({provider:'duckduckgo'}),
  },()=>{});
  const coordinator = new Coordinator(host,{tools:()=>[]} as unknown as DesktopActions);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  if (!temporary) owner.delegationRoot = workspace;
  host.catalog.save(owner);
  const decisions = new PersonalDecisionService(id=>id===owner.id);
  manager.setDecisionService(decisions);
  manager.setProjectDecisionService(decisions);
  manager.setProjectAccess({candidates:()=>[],permitted:(id,path)=>id===owner.id && path===workspace});
  const sent: {sid:string;command:Input}[] = [];
  const runners = new Map<string,unknown>();
  function open({id,workspace}:{id:string;workspace:string}) {
    if (!runners.has(id)) runners.set(id,{
      ready:true,messages:[] as Message[],pending:new Map(),callbacks:new Map(),questionTimers:new Map(),
      remotes:new Map(),tools:[],revision:0,protectedProject:workspace,
      child:{exitCode:0,signalCode:null,connected:true,once(){},on(){},off(){},kill(){},
        send(command:ToWorker){if (command.type==='send') sent.push({sid:id,command});}},
    });
    return runners.get(id);
  }
  Reflect.set(host,'open',open);
  Reflect.set(host,'live',runners);
  t.after(async()=>{coordinator.close();await host.close();rmSync(base,{recursive:true,force:true});});
  const records = Reflect.get(manager,'records') as Map<string,Assignment>;
  const receive = (sid:string,event:FromWorker) => Reflect.get(host,'receive').call(host,host.catalog.get(sid),runners.get(sid),event);
  function consume(sid:string) {
    const cmd = sent.findLast(s=>s.sid===sid)?.command;
    assert.ok(cmd);
    const id = randomUUID();
    receive(sid,{type:'message',message:{id,entryId:id,role:'user',at:Date.now(),
      text:cmd.text.slice(0,cmd.materialIndex?.length),taskOrigin:cmd.taskOrigin,taskReference:cmd.taskReference,
      ...(cmd.personalTurn && {personalTurn:{requestId:cmd.id,kind:cmd.personalTurn}})}});
    receive(sid,{type:'ack',id:cmd.id,entryId:id,status:'consumed'});
    return cmd;
  }
  function user(text:string, options:Partial<Send>={}) {
    manager.input({type:'send',id:owner.id,personalChat:true,text,requestId:randomUUID(),...options});
    return consume(owner.id);
  }
  function finish(sid=owner.id,text='收到') {
    const id = randomUUID();
    receive(sid,{type:'message',message:{id,entryId:id,at:Date.now(),role:'assistant',text,finalAnswer:true}});
    receive(sid,{type:'settled',aborted:false});
  }
  const pending = ()=>decisions.pending(owner.id);
  const call = (name:string,args:Record<string,unknown>={})=>manager.call(owner,name,args,new AbortController().signal);
  async function missing() {
    user('读取 stock.csv 汇总，保存到 total.txt。');
    await call('task_create',brief);
    finish();
    const [task] = records.values();
    assert.equal(task.status,'waiting');
    assert.equal(pending().length,1);
    assert.equal(task.runs.length,0);
    return task;
  }
  return {base,workspace,host,manager,owner,records,decisions,receive,call,sent,pending,user,consume,finish,missing};
}
