// Work visibility has two independent assertions: usable UI and the read-only preload contract.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const bridge=(q,req)=>q.page.evaluate(request=>window.friendPi.assistantWork(request),{ownerId:q.owner,...req});
const didNotRun=(before,after)=>['tasks','effects','requests','stored'].every(k=>JSON.stringify(before[k])===JSON.stringify(after[k]));
export async function personalSearch(q){
  const {btn,visible,check,shot,input}=q;
  const draft=await input().inputValue(),before=await q.state();
  await btn('搜索事项').click();
  try {
    const box=visible('.pi-global-search').first();
    await box.locator('input[aria-label="搜索事项"]').fill('周末');
    const item=box.locator('.pg-item').filter({hasText:/周末放映/}).first();
    await item.waitFor();await shot('19-personal-search');
    const text=await box.innerText();
    check('19 搜索命中事项且不显示 Work 执行记录',!await box.locator('[data-assistant-result]').count()&&!/执行会话|项目筛选|工作区|接管|已派工/.test(text),{text});
    await item.click();await visible('.pa-detail').first().waitFor();
    check('19 选中搜索项定位并引用，留在原主对话',await visible('.pi-task-reference').filter({hasText:'周末放映'}).count()===1&&await input().inputValue()===draft&&didNotRun(before,await q.state()));
  }finally{if(await btn('关闭全局搜索').isVisible())await btn('关闭全局搜索').click()}
}
export async function checkWork(q,{taskId,workSession,picked,draft}){
  const {btn,visible,input,check,shot,wait,attempt}=q;
  const before=await q.state();
  const ref=()=>visible('.pi-task-reference').first().innerText();
  const original=await ref();
  await q.drop([picked]);await visible('.pi-draft-chip').first().waitFor();
  await btn('Work Agent').click();
  try{
    const project=visible('[data-assistant-project]').first();
    const thread=()=>visible('.pi-assistant-work-thread').first();
    const work=()=>visible('.pi-assistant-work').first();
    await project.waitFor();await shot('16a-work');
    await project.click();await work().waitFor();
    const row=visible('[data-work-item]').filter({hasText:'周末放映'}).first();
    await row.waitFor();await shot('16b-project');
    check('16 用户主动进入 Work 项目，当前事项可见',await project.innerText()==='个人助理'&&await row.isEnabled()&&await visible('[data-work-item]').count()===1);
    await row.click();
    const exec=visible('[data-work-execution="'+workSession+'"]').first();
    await q.delay(340);if(await exec.isVisible())await exec.click();
    await thread().waitFor();await shot('16c-thread');
    const text=await thread().innerText();
    const actions=await work().locator('button').evaluateAll(es=>es.map(e=>e.getAttribute('aria-label')||e.innerText));
    check('16 会话可读且无接管、修改和再运行',/67/.test(text)&&/统计.txt/.test(text)&&/仅查看/.test(await work().innerText())&&!await visible('textarea,[contenteditable=true]',work()).count()&&!actions.some(x=>/接管|重试任务|重新执行|编辑|删除|发送/.test(x)),{taskId,workSession,actions,text:text.slice(0,570)});
    for(const [role,name,expected] of [['source','取货清单.csv',['春茶','花束','29','38']],['result','统计.txt',['67']]]){
      await attempt('16 文件 '+name,async()=>{
        const button=visible('[data-work-file="'+role+'"]').filter({hasText:name}).first();
        await button.click();const card=visible('.pi-assistant-work-preview').first();
        await card.waitFor();await wait(async()=>!/正在打开/.test(await card.innerText()),'preview settles',3000);
        const shown=await card.innerText();await shot('16d-'+role);
        check('16 核实 '+name+' 预览内容及只读',expected.every(x=>shown.includes(x))&&!await card.locator('textarea,[contenteditable=true]').count(),{shown});
      });
      if(await btn('关闭预览').isVisible())await btn('关闭预览').click();
    }
    await btn('搜索工作区').click();
    const box=visible('.pi-global-search').first();
    await box.locator('input[aria-label="搜索会话"]').fill('取货');
    const hit=box.locator('[data-assistant-result]').filter({hasText:/周末放映|取货统计/}).first();
    await hit.waitFor();await shot('17a-search');await hit.click();
    await thread().waitFor();await box.waitFor({state:'hidden'});
    check('17 Work 搜索定位同一只读记录',/67/.test(await thread().innerText()));
    await btn('关闭个人助理项目').click();
    const recent=visible('[data-assistant-recent="'+workSession+'"]').first();
    await recent.waitFor();await shot('17b-recent');
    check('17 关闭专属项目仍可访问普通 Work 功能',await btn('新建会话').isVisible()&&!(await work().isVisible()));
    await recent.click();await thread().waitFor();
    check('17 从最近查看精确回到同一记录',/67/.test(await thread().innerText())&&await recent.getAttribute('aria-current')==='true');
    await q.page.emulateMedia({colorScheme:'dark'});await q.delay(390);await shot('18-dark-project');
    await q.page.emulateMedia({colorScheme:'light'});
  }finally{
    for(const n of ['关闭预览','关闭全局搜索'])if(await btn(n).isVisible())await btn(n).click();
    await btn(/^Personal Agent/).click();await input().waitFor();
    const after=await q.capture('16e-return');
    check('16 返回恢复原输入、引用和附件且无接管重跑',await input().inputValue()===draft&&await visible('.pi-draft-chip').filter({hasText:'取货清单.csv'}).count()===1&&await ref()===original&&didNotRun(before,after)&&!after.tasks.some(t=>t.takeover));
  }
}
async function denied(q,requests){
  const states=[];
  for(const req of requests){
    try{await bridge(q,req);states.push({op:req.op,denied:false})}
    catch(error){const reason=error.message.slice(0,200);
      states.push({op:req.op,denied:/暂时无法|不可用|无权|没有权限|无法查看/.test(reason),reason})}
  }
  return states;
}
export async function checkAccess(q,{taskId,workSession}){
  const before=await q.state();
  const list=await bridge(q,{op:'list'});
  const item=list.items.find(v=>v.executions.some(e=>e.taskId===taskId));
  assert.ok(item,'Work list must contain the delivered task');
  const detail=await bridge(q,{op:'detail',itemId:item.id});
  const entry=detail.executions.find(e=>e.taskId===taskId&&e.sessionId===workSession);assert.ok(entry);
  const ids={itemId:item.id,sessionId:workSession};
  const thread={op:'thread',...ids};
  const read=await bridge(q,thread);
  const result=entry.files.find(f=>f.path==='统计.txt');assert.ok(result);
  const file={op:'savedFile',...ids,path:result.path,version:result.version};
  const data=await bridge(q,file);
  q.save('16f-projection',{list,detail,publicMessages:read.messages.length,result:data.text});
  q.check('16 只读桥的会话、版本和实际文件一致',read.sessionId===workSession&&data.text.trim()==='67'&&!('workToken' in read)&&!JSON.stringify([list,detail,read]).includes('workToken'));
  const wrong=randomUUID();
  const attempts=await denied(q,[{op:'list',ownerId:wrong},{...thread,ownerId:wrong},{...file,ownerId:wrong},{...thread,itemId:wrong},{...thread,sessionId:wrong},{...file,version:wrong},{...file,path:'无关.txt'}]);
  q.check('16 跨身份、错事项、错会话、错版本、无关文件均被拒绝',attempts.every(x=>x.denied)&&didNotRun(before,await q.state()),attempts);
  q.oldAccess={thread,file};
}
export async function checkRevoke(q){
  const {btn,visible,shot,check}=q;
  assert.ok(q.oldAccess,'Original access must have been verified');
  // A revoked session correctly disappears from the renderer. Check the
  // durable execution ledger independently instead of equating visibility
  // with execution. Never inspect any profile outside this test fixture.
  const runs=()=>{
    const db=new DatabaseSync(join(q.client.data,'friend-pi.sqlite'),{readOnly:true});
    try {return db.prepare('SELECT data FROM assignments ORDER BY id').all().map(row=>{
      const a=JSON.parse(row.data);
      return {id:a.id,current:a.current,runs:a.runs.map(r=>[r.id,r.status])};
    })} finally {db.close()}
  };
  const prior=runs();
  const before=await q.state();
  await visible('.pi-assignment-project').first().click();await btn(/使用.*临时|独立临时/).click();
  await q.wait(async()=>!(await q.view()).session.delegationRoot,'project removed');
  const attempts=await denied(q,Object.values(q.oldAccess));
  const list=await bridge(q,{op:'list'});
  const after=await q.state(), current=runs();
  q.save('20-revoke-proof',{prior,current,before,after,attempts});
  check('20 取消项目授权后旧执行详情和版本失效，未重跑',!list.items.length&&attempts.every(x=>x.denied)&&
    before.tasks.length===1 && !after.tasks.length && prior.length===1 && prior[0].runs.length===1 &&
    JSON.stringify(prior)===JSON.stringify(current) &&
    ['effects','requests','stored'].every(key=>JSON.stringify(before[key])===JSON.stringify(after[key])),
    {attempts,items:list.items.length,prior,current});
  try{
    await btn('Work Agent').click();await visible('[data-assistant-project]').first().click();
    await visible('.pi-assistant-work-state').filter({hasText:/暂无|暂时没有/}).first().waitFor();
    await shot('20a-work-revoked');
    check('20 撤权后 Work 列表与最近不泄露旧事项',!await visible('[data-work-item],[data-assistant-recent]').count());
    await btn('搜索工作区').click();const box=visible('.pi-global-search').first();
    await box.locator('input[aria-label="搜索会话"]').fill('取货');await q.delay(850);await shot('20b-search-revoked');
    check('20 撤权后 Work 搜索不返回旧执行',!await box.locator('[data-assistant-result]').count()&&!/取货统计/.test(await box.innerText()));
  }finally{
    if(await btn('关闭全局搜索').isVisible())await btn('关闭全局搜索').click();
    await btn(/^Personal Agent/).click();
  }
}
