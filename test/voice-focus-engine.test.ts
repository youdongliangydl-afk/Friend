import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {FromWorker,ToWorker} from '../src/pi/wire';
import {workVoiceToolAllowed} from '../src/pi/work-voice-policy';

test('real Pi worker restricts a spoken question, requires approval on confirmed revision and restores ordinary Work',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'pi-work-spoken-')));
  const workspace=join(root,'workspace');
  mkdirSync(workspace);
  const requests:string[][]=[];
  const replyQueue:Array<'text'|'write'>=[];
  const server=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw) as {tools?:{function:{name:string}}[]};
    requests.push(body.tools?.map(tool=>tool.function.name)??[]);
    const action=replyQueue.shift();
    const send=(delta:object,finish_reason:string|null=null)=>res.write('data: '+JSON.stringify({
      id:'synthetic',model:'local-stub',choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(action==='write'){
      send({role:'assistant',tool_calls:[{id:'attempt-'+requests.length,index:0,type:'function',function:{
        name:'write',arguments:JSON.stringify({path:'proposal.txt',content:'未经批准'}),
      }}]});
      send({},'tool_calls');
    }else{send({role:'assistant',content:'模拟回答。'});send({},'stop');}
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const child=fork(new URL('../src/pi/worker.ts',import.meta.url),[],{
    execArgv:['--import','tsx'],env:{HOME:root,PATH:process.env.PATH},
  });
  t.after(()=>{
    if(child.exitCode===null)child.kill('SIGKILL');
    server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true});
  });
  const events:FromWorker[]=[];
  child.on('message',(e:FromWorker)=>events.push(e));
  let cursor=0;
  async function take<K extends FromWorker['type']>(kind:K) {
    const signal=AbortSignal.timeout(15000);
    for(;;){
      while(cursor<events.length){
        const e=events[cursor++];
        if(e.type===kind)return e as Extract<FromWorker,{type:K}>;
        if(e.type==='fatal')throw Error(e.error);
        if(e.type==='request'||(kind==='request'&&e.type==='settled'))assert.fail('unexpected '+e.type+' '+JSON.stringify(events.slice(-5)).slice(0,1250));
      }
      await once(child,'message',{signal});
    }
  }
  const send=(cmd:ToWorker)=>child.send(cmd);
  send({type:'init',workspace,dataDir:join(root,'session'),id:'isolated-chat',kind:'chat',
    config:{model:'local-stub',apiKey:'synthetic-local-only',baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions'},
    web:{provider:'duckduckgo'},
    remote:[{name:'mac_control',description:'stub only',schema:{type:'object',properties:{}}}]});
  await take('ready');
  replyQueue.push('write','text');
  send({type:'send',mode:'followUp',text:'为什么布局会变化？',id:'work-voice-query-'+randomUUID()});
  await take('settled');
  assert.ok(requests.length>0);
  assert.ok(requests[0].includes('read'));
  assert.ok(requests.every(row=>row.every(tool=>workVoiceToolAllowed('query',tool))),JSON.stringify(requests));
  assert.ok(!existsSync(join(workspace,'proposal.txt')));
  const second=requests.length;
  replyQueue.length=0;replyQueue.push('write','text');
  send({type:'send',mode:'steer',text:'修订文字。',id:'work-voice-'+randomUUID()});
  const {request}=await take('request');
  assert.equal(request.tool,'write');assert.equal(request.kind,'approval');
  assert.equal(requests[second].includes('mac_control'),false);
  assert.ok(requests[second].includes('write'));
  send({type:'answer',id:request.id,value:false});
  await take('settled');
  assert.ok(!existsSync(join(workspace,'proposal.txt')));
  send({type:'send',mode:'followUp',text:'继续普通对话',id:randomUUID()});
  await take('settled');
  assert.ok(requests.at(-1)?.includes('write'));
  assert.ok(requests.at(-1)?.includes('mac_control'));
});
