import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';

type Input = {
  tools?: {function:{name:string}}[];
  messages:{role:string;content:string|{type:string;text?:string}[];tool_call_id?:string}[];
};
const text=(m:Input['messages'][number])=>typeof m.content==='string'?m.content:
  (m.content??[]).filter(p=>p.type==='text').map(p=>p.text).join('\n');
const names=(body:Input)=>body.tools?.map(t=>t.function.name)??[];
const system=(body:Input)=>body.messages.filter(m=>m.role==='system'||m.role==='developer').map(text).join('\n');
const call=(id:string,name:string,args:Record<string,unknown>)=>({id,name,args});
const visual=['show_ui','show_chart','show_widget','show_image'];
const prompt=/\bshow_(?:ui|chart|image|widget)\b|直接展示适合交互的表格|视图已在对话中展示/iu;

// Observe the protocol as transmitted by a real Pi worker. Never trim tool
// schemas, patch the runner, or turn the provider into an authorization layer.
for (const explicit of [true,false]) test(
  'a resumed managed execution delivers without display tools while Personal and ordinary Work keep UI · '+
  (explicit?'full brief':'paraphrased brief'),async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'friend-background-')));
  const workspace=join(base,'warehouse');
  mkdirSync(workspace);
  const worker=join(base,'real-worker.mjs');
  writeFileSync(worker,`import ${JSON.stringify(import.meta.resolve('tsx/esm'))};await import(${JSON.stringify(new URL('../src/pi/worker.ts',import.meta.url).href)});`);
  const source='inbound.csv',output='units.txt',content='name,qty\npen,18\nbook,24';
  const limit='仅用内置文件工具，不运行命令，不联网，不外发。';
  const original='请帮我读取 '+source+'，把 qty 列加起来，保存到 '+output+'，只写整数。'+limit;
  // The second request deliberately omits the file-only phrase. Tool isolation
  // must follow the live delegation, independently of the model's wording.
  const goal='读取 '+source+'，合计 qty 列，保存到 '+output+'，只写整数。'+
    (explicit?limit:'不要使用终端、网络或对外发送。');
  const aside='顺便讲讲周末如何休息。';
  const ordinary='展示一下今天的可用图表。';
  const normal:Input[]=[],personal:Input[]=[],work:Input[]=[],reviews:Input[]=[];
  const faults:string[]=[];
  let taskId:string|undefined,total:number|undefined,submitted=false;
  function provider(body:Input) {
    const branch=body.messages.findLastIndex(m=>m.role==='user');
    const input=branch>=0?text(body.messages[branch]):'';
    const receipt=body.messages.slice(branch+1).findLast(m=>m.role==='tool');
    const key=receipt?.tool_call_id;
    const result=()=>JSON.parse(text(receipt!));
    if(input.includes(ordinary)){normal.push(body);return '可以展示图表。'}
    if(input.includes('[Friend 任务事件]')){
      reviews.push(body);
      if(!key)return call('inspect','task_inspect',{taskId});
      const r=result();
      if(key==='inspect'){
        assert.equal(r.status,'review');assert.ok(r.deliveryFiles.some((file:{path:string;version?:string})=>file.path===output&&file.version));
        return call('review','task_review',{taskId,runId:r.runId,verdict:'done',summary:'已保存合计 '+total+'。'});
      }
      assert.equal(r.status,'done');
      return '已核对。';
    }
    if(names(body).includes('task_create')){
      personal.push(body);
      if(input.includes(aside)){
        if(!key)return call('supply','task_supply_files',{});
        assert.equal(result().status,'resolved');
        submitted=true;return '资料已补齐。';
      }
      if(!key)return call('create','task_create',{title:'汇总到货量',topic:'仓储核对',agentMode:'standard',
        goal,noTerminal:true,outputPaths:[output]});
      const r=result();
      assert.deepEqual(r.waitingForInputs,[source]);
      taskId=r.taskId;
      return '等待到货明细。';
    }
    work.push(body);
    if(!key)return call('read','read',{path:source});
    if(key==='read'){
      assert.equal(result().content,content);
      total=String(result().content).split('\n').slice(1).reduce((acc,line)=>acc+Number(line.split(',')[1]),0);
      return call('write','write',{path:output,content:String(total)});
    }
    assert.equal(key,'write');
    assert.equal(result().status,'applied');
    return '合计 '+total+'，已保存到 '+output+'。';
  }
  const server=createServer(async(req,res)=>{
    try{
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
      let raw='';for await (const part of req)raw+=part;
      const action=provider(JSON.parse(raw));
      const message=typeof action==='string'?{content:action}:{tool_calls:[{index:0,id:action.id,type:'function',
        function:{name:action.name,arguments:JSON.stringify(action.args)}}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const item of [{delta:{role:'assistant',...message},finish_reason:null},
        {delta:{},finish_reason:typeof action==='string'?'stop':'tool_calls'}])
        res.write('data: '+JSON.stringify({id:'background',model:'fixture',choices:[{index:0,...item}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }catch(error){faults.push(String(error));res.writeHead(400).end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const baseUrl='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions';
  const host=new PiHost(join(base,'profile'),worker,{
    get:()=>({profiles:[{id:'local',active:true,locked:false,model:'fixture',baseUrl}],defaultMode:'steer',permission:'ask',
      desktop:{generativeUI:true},webConfigured:false,webProvider:'duckduckgo'}),
    model:()=>({model:'fixture',baseUrl,apiKey:'fixture-background'}),web:()=>({provider:'duckduckgo'}),
  },()=>{});
  const coordinator=new Coordinator(host,{tools:()=>[]} as unknown as DesktopActions);
  t.after(async()=>{
    coordinator.close();
    try{await host.close()}finally{server.closeAllConnections();server.close();rmSync(base,{recursive:true,force:true});}
  });
  const manager=coordinator.manager, owner=host.catalog.get(manager.ensure());
  owner.delegationRoot=workspace;host.catalog.save(owner);
  const decisions=new PersonalDecisionService(id=>id===owner.id);
  manager.setDecisionService(decisions);manager.setProjectDecisionService(decisions);
  manager.setProjectAccess({candidates:()=>[],permitted:(id,path)=>id===owner.id&&path===workspace});
  const wait=async(ok:()=>boolean,label:string)=>{
    const until=Date.now()+30000;
    while(!ok()&&Date.now()<until&&!faults.length)await delay(30);
    assert.deepEqual(faults,[]);
    assert.ok(ok(),label+' '+JSON.stringify(host.catalog.list().map(s=>[s.kind,s.status,s.error])));
  };
  const regular=host.create({workspace,title:'常规任务'});
  host.send({type:'send',id:regular.id,text:ordinary});
  await wait(()=>normal.length>0&&regular.status==='idle','regular chat');
  manager.input({type:'send',id:owner.id,requestId:randomUUID(),personalChat:true,text:original});
  await wait(()=>!!taskId&&owner.status==='idle'&&decisions.pending(owner.id).length===1,'missing source');
  assert.equal(work.length,0);
  const [d]=decisions.pending(owner.id);
  const selected=join(base,source);
  writeFileSync(selected,content);host.draftMaterials.scope(owner,true);
  host.selectionCurrent=(id,path)=>id===owner.id&&path===selected;
  manager.input({type:'send',id:owner.id,requestId:randomUUID(),personalChat:true,text:'资料到了，继续。'+aside,
    matterId:d.matterId,attachments:[selected],supply:{decisionId:d.id,token:d.token}});
  await wait(()=>host.view(owner.id).pending.length>0,'owner approval for the resumed write');
  const resumed=manager.list().find(task=>task.id===taskId);
  assert.ok(resumed?.sessionId);
  const cards=host.view(owner.id).pending;
  assert.equal(cards.length,1);
  const [card]=cards;
  const pending=host.pending(resumed.sessionId);
  assert.equal(pending.length,1);
  assert.equal(pending[0].id,card.id);
  assert.equal(pending[0].callId,'write');
  assert.equal(card.kind,'approval');
  assert.equal(card.tool,'write');
  assert.equal(card.risk,'write');
  assert.equal(card.target,join(workspace,output));
  assert.equal(card.before,'');
  assert.equal(card.after,'42');
  assert.equal(existsSync(join(workspace,output)),false);
  manager.answer({type:'answer',id:owner.id,requestId:card.id,value:true});
  const decision=host.catalog.db.prepare('SELECT sid,actor,tool,approved FROM decisions WHERE id=?').get(card.id);
  assert.deepEqual(decision&&{...decision},{sid:resumed.sessionId,actor:'user',tool:'write',approved:1});
  await wait(()=>submitted&&owner.status==='idle'&&!!manager.personalFeedback(owner)?.reports.length,'review and report');
  const [assignment]=manager.list();
  assert.equal(assignment.id,taskId);assert.equal(assignment.runs.length,1);assert.equal(assignment.status,'done');
  assert.equal(assignment.terminalRestriction,'task');assert.equal(manager.managed(host.catalog.get(assignment.sessionId)),true);
  assert.equal(decisions.pending(owner.id).length,0);
  assert.deepEqual(host.view(owner.id).pending,[]);
  const reports=manager.personalFeedback(owner)!.reports;
  assert.equal(reports.length,1);assert.equal(reports[0].items[0].files[0].path,output);
  assert.ok(existsSync(join(workspace,output)));assert.equal(readFileSync(join(workspace,output),'utf8'),'42');
  assert.equal(readFileSync(join(workspace,source),'utf8'),content);
  assert.equal(work.length,3);assert.ok(personal.length>=4&&reviews.length>=3);
  const summary=(b:Input)=>({ui:names(b).filter(n=>visual.includes(n)),advice:prompt.test(system(b)),
    read:names(b).includes('read'),write:names(b).includes('write'),shell:names(b).includes('run_shell')});
  t.diagnostic(JSON.stringify({ordinary:summary(normal[0]),assistant:summary(personal[0]),work:work.map(summary),
    fileOnlyInBrief:work[0].messages.filter(m=>m.role==='user').map(text).join('\n').includes(limit),
    networkTools:names(work[0]).filter(n=>['web_search','fetch_url'].includes(n)),result:total,reports:reports.length}));
  assert.ok(visual.every(n=>names(normal[0]).includes(n)));assert.match(system(normal[0]),prompt);
  for(const body of personal){
    assert.ok(names(body).includes('show_ui')&&names(body).includes('show_chart'));
    assert.match(system(body),prompt);
  }
  for(const body of work){
    const input=body.messages.filter(m=>m.role==='user').map(text).join('\n');
    assert.ok(input.includes(goal));assert.ok(!input.includes(aside));assert.ok(!input.includes(original));
    assert.equal(input.includes(limit),explicit);
    assert.match(input,/禁用终端和脚本/);
    assert.ok(names(body).includes('read')&&names(body).includes('write'));
    assert.ok(!names(body).includes('run_shell')&&!names(body).includes('run_tests'));
    assert.deepEqual(names(body).filter(n=>visual.includes(n)),[]);
    assert.doesNotMatch(system(body),prompt);
  }
});
