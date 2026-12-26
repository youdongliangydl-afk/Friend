// Drive the client against a deterministic provider. File IO, child worker and Pi are real.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fixture, isolatedApp, eventually, lastUser, tool, toolText, toolNames } from './pi-desktop-fixture.mjs';

const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright','ordinary');
mkdirSync(out,{recursive:true});
const src='进度记录 '.repeat(180);
const info={passed:false,errors:[]};
const server=await fixture((body,index)=>{
  const input=lastUser(body);
  const messages=body.messages;
  const last=messages.at(-1);
  const answer=(text,read=9940)=>({content:text,usage:{prompt_tokens:10000,completion_tokens:21,total_tokens:10021,prompt_tokens_details:{cached_tokens:read}}});
  if (input==='请只核对验收表') {
    assert.deepEqual(toolNames(body),['read']);
    info.narrow=true;
    if(last.role==='user') return tool('read',{path:'验收表.txt'},'check');
    assert.equal(JSON.parse(toolText(body).at(-1)).content,'已通过 17 项');
    return answer('验收表中 17 项通过。');
  }
  assert(toolNames(body).includes('read_batch'));
  assert(!toolNames(body).includes('codemode'));
  assert.deepEqual(toolNames(body),[...toolNames(body)].sort());
  const after=last.role==='tool'?last.tool_call_id:null;
  if(input==='请核对本周的项目进展，并整理一份给团队看的简报。') {
    if(!after) return tool('read_batch',{paths:['进展.txt','验收表.txt','进展.txt']},'batch');
    const batch=JSON.parse(toolText(body).at(-1));
    assert.deepEqual(batch.items.map(i=>i.path),['进展.txt','验收表.txt']);
    info.batch=batch.succeeded;
    return answer('## 本周项目简报\n\n**17 项验收已通过，2 项待复核。**\n\n| 工作 | 本周进展 |\n| --- | --- |\n| 客户端 | 已完成导航和搜索优化 |\n| 文档 | 完成快速上手指南 |\n| 验收 | 弱网和大文件场景待复核 |\n\n### 下一步\n\n先复测弱网下的消息恢复，再核对大文件预览。',9800);
  }
  if(input==='请让一个子任务独立核对验收表。') {
    if(!after) return tool('spawn_agent',{title:'验收核对',prompt:'请只核对验收表',readFiles:['验收表.txt']},'spawn');
    const result=JSON.parse(toolText(body).at(-1));
    if(after==='spawn') return tool('list_agents',{waitForAll:[result.id],collectReady:true,timeoutMs:30000},'collect');
    info.coverage=result.receipts[0].readCoverage;
    assert.deepEqual(info.coverage,{complete:['验收表.txt'],unconfirmed:[]});
    return answer('已核对，17 项通过。');
  }
  assert.equal(input,'再确认同一份日志。');
  if(!after) return tool('read',{path:'日志.txt'},'read1');
  if(after==='read1')return tool('read',{path:'日志.txt'},'read2');
  const pair=toolText(body).slice(-2).map(s=>JSON.parse(s));
  assert.equal(pair[0].content,src);
  assert.equal(pair[1].unchanged,true);
  assert.equal(pair[1].toolCallId,'read1');
  info.compact=true;
  return answer('两次读取的文件内容一致。');
});
const client=await isolatedApp(server,process.argv[2],{hidden:true});
try {
 const {page,app}=await client.launch();
 page.setDefaultTimeout(24000);
 page.on('pageerror',e=>info.errors.push(e.message));
 info.hidden=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused()));
 assert(info.hidden);
 const shots=async name=>page.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
 const sessions=()=>page.evaluate(async()=>(await window.friendPi.snapshot()).sessions);
 const ids=new Set((await sessions()).map(s=>s.id));
 await page.getByRole('button',{name:'新建会话',exact:true}).first().click();
 const entry=await eventually(async()=>(await sessions()).find(s=>s.kind==='chat'&&!ids.has(s.id)),'new');
 assert(entry.workspace.startsWith(client.root+'/'));
 // The host can commit the new session before React switches the visible editor.
 const activeSession=page.locator('[data-visible-session="'+entry.id+'"]').filter({visible:true}).first();
 await activeSession.waitFor();
 info.sessionSelected=entry.id;
 const view=()=>page.evaluate(id=>window.friendPi.view(id),entry.id);
 await page.evaluate(id=>window.friendPi.act({type:'agentMode',op:'switch',id,mode:'standard'}),entry.id);
 await eventually(async()=>(await view()).session.agentMode==='standard','standard');
 writeFileSync(join(entry.workspace,'进展.txt'),'导航和搜索已优化，快速上手文档完成。弱网消息恢复、大文件预览两项待复核。');
 writeFileSync(join(entry.workspace,'验收表.txt'),'已通过 17 项');
 writeFileSync(join(entry.workspace,'日志.txt'),src);
 const field=page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
 async function ask(input,expected) {
   await activeSession.waitFor();
   await field.fill(input);
   assert.equal(await field.inputValue(),input);
   await field.press('Enter');
   await eventually(async()=>!(await field.inputValue()),'消息未提交');
   assert.ok(await eventually(async()=> (await view()).messages.some((m)=>m.role==='user'&&m.text===input),
     '主会话没有收到这次输入'));
   await eventually(async()=>{
     if(server.errors.length) throw Error(server.errors.join(',').slice(0,500));
     const v=await view();
     return v.session.status==='idle' && v.messages.at(-1)?.text?.includes(expected);
   },expected,35000).catch(async(error)=>{
     const current=await view();
     info.failure={requests:server.requests.length,status:current.session.status,error:current.session.error,
       transcript:current.messages.map(({role,tool,text})=>[role,tool,text.slice(0,140)])};
     throw error;
   });
 }
 await ask('请核对本周的项目进展，并整理一份给团队看的简报。','先复测');
 await page.getByText('本周项目简报',{exact:true}).first().waitFor();
 await shots('brief');
 await ask('请让一个子任务独立核对验收表。','已核对，17 项');
 await ask('再确认同一份日志。','两次读取的文件内容一致');
 const raw=(await view()).messages.filter(m=>m.tool==='read');
 assert.equal(raw.length,2);
 assert(raw.every(m=>JSON.parse(m.text).content===src));
 info.originals=raw.length;
 await page.getByRole('tab',{name:'轨迹',exact:true}).click();
 const cache=page.locator('.pi-trace-cache');
 await cache.first().waitFor({state:'attached'});
 const count=await cache.count();
 assert(count>3);
 const low=page.locator('.pi-trace-cache-filter');
 await low.click();
 await eventually(async()=>await cache.count()>0&&await cache.count()<count,'filter actually reduced rows');
 assert.equal(await page.locator('.pi-trace-cache[data-cache-hit="normal"]').count(),0);
 info.filtered=await cache.count();
 await low.click();
 await eventually(async()=>await cache.count()===count,'restored rows');
 await shots('trace');
 assert.deepEqual(info.errors,[]);
 info.passed=true;
} finally {
 writeFileSync(join(out,'result.json'),JSON.stringify(info,null,2));
 await client.close();await server.close();
}
