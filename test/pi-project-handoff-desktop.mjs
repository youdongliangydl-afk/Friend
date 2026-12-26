// End-to-end project handoff. The fixture supplies model choices only. Pi must admit and
// review the files, select the correct project and transfer the immutable artifact.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright'),'project-handoff');
mkdirSync(output,{recursive:true});
const waitSource = deferred(),waitConsumer = deferred();
const matter = '接口文档与页面';
const goal = '先在第一个项目生成并验收 contract.json，再把它交给第二个项目，按其字段编写 page.md。';
const data = JSON.stringify({field:'listPrice',label:'商品原价',unit:'CNY',example:357.24});
const product = '# 价格字段\n\n商品原价（listPrice）以 CNY 为单位显示，例如 357.24。\n';
const unauthorised = 'private-never-forwarded-1783';
const sha = (body) => createHash('sha256').update(body).digest('hex');
const proof = {
  source:JSON.parse(readFileSync(join(repo,'dist-pi/build-info.json'),'utf8')).sourceSha256,
  passed:false,fixtureModel:true,checks:[],errors:[],events:[],screens:[],
};
let sourceId,consumerId;
const model=await fixture((body,index)=>{
  const input=lastUser(body);
  const previous=body.messages.slice(body.messages.findLastIndex((message)=>message.role==='user')+1)
    .filter((message)=>message.role==='tool').at(-1);
  const call=(op,args,key=op)=>tool(op,args,key+'_'+index);
  const key=previous?.tool_call_id?.split('_')[0];
  let result;
  if (previous) {
    try { result=JSON.parse(toolText(body).at(-1)); } catch { result={issue:toolText(body).at(-1)?.slice(0,200)}; }
  }
  const who=toolNames(body).includes('task_create')?'manager':input.includes('使用前置')?'consumer':'producer';
  proof.events.push({index,who,key,status:result?.status,problem:result?.issue});
  if(who==='manager') {
    if (input.includes('[Friend 任务事件]')) {
      const entries=JSON.parse(input.slice(input.indexOf('[Friend 任务事件]')+'[Friend 任务事件]'.length).trim());
      const target=entries.find((e)=>e.eventKind==='review');
      if (!target) return '本次无须接管。';
      if (!key) return call('task_inspect',{taskId:target.taskId},'inspect');
      if (key==='inspect') {
        assert.equal(result.status,'review',JSON.stringify(result));
        return call('task_review',{taskId:target.taskId,runId:result.runId,verdict:'done',
          summary:target.taskId===sourceId?'接口字段及版本已核对。':'页面与指定接口文件已核对。'},'accept');
      }
      assert.equal(result.status,'done',JSON.stringify(result));
      return '这段过程反馈应静默。';
    }
    if (!input.includes('contract.json')) return '准备交办。';
    if (!key) return call('task_create',{projectIndex:1,title:'输出接口契约',goal:'编写 contract.json',outputPaths:['contract.json']},'producer');
    if (key==='producer') {
      assert.ok(result.taskId,JSON.stringify(result));
      sourceId=result.taskId;
      return call('task_create',{projectIndex:2,title:'接入价格字段',goal:'使用前置数据编写 page.md',outputPaths:['page.md'],
        dependsOn:[{taskId:sourceId,path:'contract.json'}]},'consumer');
    }
    if (key==='consumer') {
      assert.equal(result?.dependencyState,'waiting',JSON.stringify(result));
      consumerId=result.taskId;
    }
    return '这段中间消息应静默。';
  }
  if (who==='consumer') {
    assert.ok(input.includes(data),'未收到前置版本的实际文件');
    assert.equal(input.includes(unauthorised),false);
    if (!key) return {...call('write',{path:'page.md',content:product}),hold:waitConsumer.promise};
    return '已完成页面说明。';
  }
  if (!key) return {...call('write',{path:'contract.json',content:data}),hold:waitSource.promise};
  return '已写入接口文件。';
});
const app=await isolatedApp(model,process.env.FRIEND_TEST_CANDIDATE,{hidden:true});
const first=join(app.root,'source','工作台'),second=join(app.root,'consumer','工作台');
for(const dir of [first,second]) mkdirSync(dir,{recursive:true});
writeFileSync(join(first,'other.txt'),unauthorised);
let page;
const button=(name)=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
const act=(input)=>page.evaluate((action)=>window.friendPi.act(action),input);
const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
const view=(id)=>page.evaluate((sid)=>window.friendPi.view(sid),id);
const check=(read,label)=>eventually(async()=>{
  if (model.errors.length||proof.errors.length) throw Error(JSON.stringify([model.errors,proof.errors]));
  return read();
},label,30000);
async function capture(name) {
  await page.mouse.move(0,0);
  await page.screenshot({path:join(output,name+'.png'),animations:'disabled',scale:'css'});
  proof.screens.push(name+'.png');
}
try {
  const client=await app.launch();
  page=client.page;
  page.on('pageerror',(e)=>proof.errors.push(String(e)));
  await page.setViewportSize({width:1170,height:880});
  await client.app.evaluate(({dialog},folders)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folders.shift()]});
  },[first,second]);
  await button('Work Agent').click();
  for (const title of ['接口项目','前端项目']) await act({type:'new',choose:true,fromWork:true,title});
  await button('Personal Agent').click();
  await button('主对话').click();
  const owner=await check(async()=>(await snap()).assistantId,'没有主助理');
  const reports=async()=>(await view(owner)).messages.filter((m)=>m.personalDelivery);
  const decisionCount=()=>page.evaluate((ownerId)=>window.friendPi.personalTasks({op:'decisionCount',ownerId}),owner);
  await act({type:'createMatter',id:owner,requestId:randomUUID(),title:matter,goal,projects:[first,second],files:[],dispatch:true});
  const records=await check(async()=>consumerId && (await snap()).tasks,'没有分派两个项目');
  const consumer=records.find((t)=>t.id===consumerId),producer=records.find((t)=>t.id===sourceId);
  assert.equal(consumer.workspace,second);
  assert.equal(producer.workspace,first);
  assert.equal(consumer.dependencyState,'waiting');
  assert.equal(consumer.runs.length,0);
  assert.equal((await view(consumer.sessionId)).messages.length,0);
  assert.equal((await decisionCount()).count,0);
  assert.equal(existsSync(join(second,'page.md')),false);
  assert.equal((await reports()).length,0);
  await button('任务面板').click();
  await button('查看任务详情：'+matter).click();
  await page.getByText('等待前置成果',{exact:true}).first().waitFor();
  await capture('01-等待前置成果');
  proof.checks.push('同名不同目录使用明确项目编号，验收前下游会话零输入、零执行、零待办');
  waitSource.resolve();
  await check(()=>proof.events.some((event)=>event.who==='consumer'),'前置版本通过后未交接');
  assert.equal((await snap()).tasks.find((t)=>t.id===sourceId).status,'done');
  assert.equal((await snap()).tasks.find((t)=>t.id===consumerId).dependencyState,'pinned');
  assert.equal((await reports()).length,0);
  assert.equal(readFileSync(join(first,'contract.json'),'utf8'),data);
  assert.equal(existsSync(join(second,'contract.json')),false);
  assert.equal(existsSync(join(second,'other.txt')),false);
  assert.equal(existsSync(join(second,'page.md')),false);
  await page.getByText('使用已核验的前置版本',{exact:true}).first().waitFor();
  await capture('02-固定输入版本');
  proof.checks.push('仅交接已验收的 contract.json，其他文件及目录权限不随之转交');
  waitConsumer.resolve();
  await check(async()=>(await reports()).length===1,'交接没有形成一次终报');
  assert.equal(readFileSync(join(second,'page.md'),'utf8'),product);
  assert.equal(readFileSync(join(first,'other.txt'),'utf8'),unauthorised);
  assert.equal(existsSync(join(first,'page.md')),false);
  const tasks=(await snap()).tasks;
  assert.ok(tasks.length===2 && tasks.every((t)=>t.status==='done' && t.runs.length===1));
  assert.equal((await reports())[0].personalDelivery.items.length,2);
  assert.equal((await view(owner)).messages.filter((m)=>m.role==='assistant').length,1);
  assert.equal((await decisionCount()).count,0);
  await page.getByRole('button',{name:/^查看交付汇报/}).first().waitFor();
  await capture('03-两份成果一次交付');
  proof.checks.push('两侧各执行一次，生成内容和版本相符，主对话只有一份交付');
  proof.files=tasks.map((task)=>({session:task.sessionId,task:task.id,version:task.files[0]?.version,
    hash:sha(readFileSync(join(task.workspace,task.files[0].path)))}));
  proof.passed=true;
} catch(error) {
  process.exitCode=1;
  proof.error=String(error.stack??error).slice(0,1300);
  if(page && !page.isClosed()) {
    proof.visible=(await page.locator('body').innerText().catch(()=>'' )).slice(0,1100);
    await capture('diagnostic').catch(()=>{});
  }
} finally {
  waitSource.resolve();
  waitConsumer.resolve();
  await app.close().catch(()=>{});
  await model.close().catch(()=>{});
  writeFileSync(join(output,'result.json'),JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify({passed:proof.passed,checks:proof.checks,error:proof.error,errors:proof.errors}));
}
