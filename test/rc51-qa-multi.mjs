// A real missing-input task plus a second, explicitly seeded empty party record.
// Creation acceptance is separate (rc51-qa-fresh). No pending decision is injected.
import assert from 'node:assert/strict';
import { writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { lastUser, userTexts, tool, toolText } from './pi-desktop-fixture.mjs';
import { run } from './rc51-qa-harness.mjs';
const party='聚会筹备',movie='周末放映',source='取货清单.csv';
const goal='请读取 取货清单.csv 的数量列，求和并保存到统计.txt。';
const ask='请先问我聚会预计人数，等我回复再继续。',answer='这次按 8 人准备。',question='这次聚会有几人参加？';
const draft='这份清单我还在检查，先不要发送。';
let partyId,movieId;
await run('multi',(q,b,n,e)=>{
  const text=lastUser(b),prev=b.messages.at(-1).role==='tool';
  const r=userTexts(b).findLast(t=>t.startsWith('Friend 当前记录。'));
  const ctx=r&&JSON.parse(r.slice(r.indexOf('{')));
  e.selected=ctx?.selectedMatter?.matterId;e.text=text.slice(-180);
  if(prev)e.result=toolText(b).at(-1)?.slice(0,460);
  if(text.includes(goal)){
    if(!prev)return tool('task_create',{title:'取货统计',topic:movie,goal,outputPaths:['统计.txt'],noTerminal:true},'multi_missing');
    const res=JSON.parse(toolText(b).at(-1));
    assert.deepEqual(res.waitingForInputs,[source]);
    return '还需要一份取货清单.csv。';
  }
  assert.equal(e.selected,partyId);
  if(text.includes(ask)){
    if(!prev)return tool('ask_user',{question,options:['8 人','12 人']},'multi_party');
    return '聚会人数也可以稍后告诉我。';
  }
  assert.ok(text.includes(answer));
  if(!prev){
    const d=ctx.pendingDecisions.find(r=>r.title===question);
    assert.equal(d.action,'answer');
    return tool('task_reply',{index:d.index,quote:answer},'multi_answer');
  }
  assert.equal(JSON.parse(e.result).status,'resolved');
  return '好的，按 8 人准备。';
},async q=>{
  const {visible,wait,check,capture,shot,btn,send,input}=q;
  const chip=()=>visible('.pi-task-reference').first();
  const row=name=>visible('.pa-matter__open').filter({hasText:name}).first();
  const strip=()=>visible('.pa-status-toggle').first();
  await visible('.pi-assignment-project').first().click();await btn(/选择.*文件夹/).click();
  await wait(async()=>(await q.view()).session.delegationRoot===q.project,'user selected folder');
  await send(goal+' 不使用终端、网络或外发。');await wait(async()=>(await q.decisions()).length===1,'one missing');await q.idle();
  const missing=(await q.decisions())[0];movieId=missing.matterId;
  assert.ok(movieId);assert.deepEqual(missing.paths,[source]);
  q.proof.seed='Only the additional empty party record was pre-created via the real createMatter action, dispatch=false.';
  await q.page.evaluate(({id,title})=>window.friendPi.act({type:'createMatter',id,title,goal:'确认聚会人数',personalChat:true,projects:[],files:[],requestId:crypto.randomUUID(),dispatch:false}),{id:q.owner,title:party});
  partyId=(await q.snap()).matters.find(m=>m.title===party).id;
  assert.ok(partyId&&partyId!==movieId);
  if(await btn('返回事项').isVisible())await btn('返回事项').click();
  await row(party).click();await chip().waitFor();
  await send(ask,'人数也可以稍后');
  await wait(async()=>(await q.decisions()).length===2,'two independent decisions');
  const both=await capture('03a-two');
  check('03 两条真实待办且仅一个项目任务',both.tasks.length===1&&both.decisions.some(d=>d.id===missing.id)&&both.decisions.some(d=>d.matterId===partyId&&d.title===question));
  await btn('返回事项').click();await row(movie).click();
  await strip().click();
  const list=visible('.pa-pending-list').first();await list.waitFor();await shot('03b-list');
  const choices=await list.locator('button').allInnerTexts();
  check('03 展开可分别辨认两件事',choices.length===2&&choices.some(v=>v.includes(party))&&choices.some(v=>v.includes(movie)),{choices});
  await list.locator('button').filter({hasText:party}).first().click();
  await wait(async()=>(await chip().innerText()).includes(party),'party reference');
  check('03 点选仅改变上下文，不核销任何待办',(await q.decisions()).length===2&&q.service.requests.length===both.requests);
  await send(answer,'按 8 人准备');
  const after=await capture('03c-answered');
  check('03 仅处理人数，缺件原单保留',after.decisions.length===1&&after.decisions[0].id===missing.id&&after.decisions[0].matterId===movieId&&after.tasks.length===1&&!after.tasks[0].runs.length&&q.proof.events.at(-1).selected===partyId&&after.messages.filter(m=>m.role==='user').at(-1).ref===partyId);
  await strip().click();await wait(async()=>(await chip().innerText()).includes(movie),'single missing reference');
  const path=join(q.out,source);writeFileSync(path,'物品,数量\n春茶,29\n花束,38',{flag:'wx'});
  await input().fill(draft);await q.drop([path]);await visible('.pi-draft-chip').first().waitFor();await shot('04a-pickup');
  const original=await chip().innerText();
  const quote=visible('.pi-quoted-task').filter({hasText:party}).last();
  await quote.click();
  await wait(async()=>(await visible('.pa-detail').first().innerText()).includes(party),'history only');
  const history=await capture('04b-only-position');
  check('04 点历史引用只定位右侧，保留原引用、草稿和附件',original.includes(movie)&&await chip().innerText()===original&&await input().inputValue()===draft&&await visible('.pi-draft-chip').filter({hasText:source}).count()===1&&history.requests===after.requests&&history.decisions[0].id===missing.id&&!history.tasks[0].runs.length&&!readdirSync(q.project).length);
});
