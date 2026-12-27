// Actual Friend desktop delegation, mounted views and IPC. Only model choices are scripted.
// Run separate processes for the explicit, --auto and --source cases, each in a fresh directory.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../scripts/pi-runtime.mjs';
import { deferred, userTexts, lastUser, toolNames, toolText, tool } from './pi-desktop-fixture.mjs';
import { run } from './rc51-qa-harness.mjs';
import { checkWork, checkAccess, personalSearch, checkRevoke } from './rc51-qa-work.mjs';

const source='取货清单.csv',output='统计.txt';
const data='物品,数量\n春茶,29\n花束,38';
const title='周末放映',subject='取货统计';
const goal='请读取 取货清单.csv，把数量列相加，将结果保存到统计.txt，只写十进制数字。完成后告诉我合计。';
const initial=goal+' 只用内置文件工具，不用终端、网络或外发。完成后一次告诉我。';
const unrelated='先聊别的，周末下午两小时去哪儿好？';
const headers='先别补件，只告诉我表头是什么。';
const supply='这是周末放映缺的清单，请补齐并继续原任务。再告诉我有哪两样物品。';
const fromFolder='我已经把取货清单.csv 放回原目录了，请核对后继续。';
const follow='上次春茶有多少？只看原来的汇报，不改文件。';
const during='我再看一眼，清单第二样物品是什么？';
const mode=process.argv.includes('--source')?'source':process.argv.includes('--auto')?'auto':'explicit';
const hold=deferred();
let taskId,workSession,actualMatter,mayRun=false,allowWrite=false,readCsv,receivedSupply=false;
const pathOf=(q,name)=>join(q.project,name);
const parse=(body)=>JSON.parse(toolText(body).at(-1));
function response(q,body,n,event){
  const text=lastUser(body),last=body.messages.at(-1);
  const prev=last.role==='tool'?last.tool_call_id:undefined;
  const tools=toolNames(body);
  const raw=userTexts(body).findLast(v=>v.startsWith('Friend 当前记录。'));
  const ctx=raw&&JSON.parse(raw.slice(raw.indexOf('{')));
  const call=(name,args,gate)=>({...tool(name,args,'rc51_'+name+'_'+n),...(gate?{hold:gate}: {})});
  event.input=text.slice(-275);event.previous=prev;
  event.reference=ctx?.selectedMatter?.matterId;event.supply=ctx?.pendingSupply?.matterId;
  if(prev){event.result=toolText(body).at(-1)?.slice(0,720)}
  if(text.includes('[Friend 任务事件]')){
    event.role='review';
    const batch=JSON.parse(text.slice(text.indexOf('[Friend 任务事件]')+'[Friend 任务事件]'.length).trim());
    assert.ok(batch.some(e=>e.taskId===taskId&&e.eventKind==='review'));
    if(!prev)return call('task_inspect',{taskId});
    const r=parse(body);
    assert.equal(r.taskId,taskId);
    if(prev.startsWith('rc51_task_inspect_')){
      assert.equal(r.status,'review');assert.ok(r.runId);
      assert.ok(r.deliveryFiles.some(f=>f.path===output&&f.snapshotAvailable));
      assert.equal(readFileSync(pathOf(q,output),'utf8'),String(readCsv.total));
      return call('task_review',{taskId,runId:r.runId,verdict:'done',summary:'已复查清单的数量合计与保存的文件。'});
    }
    assert.ok(prev.startsWith('rc51_task_review_')&&r.status==='done');
    return '已核对本版。';
  }
  if(tools.includes('task_create')||tools.includes('task_reply')||tools.includes('task_supply_files')){
    event.role='personal';
    if(text.includes(unrelated))return '可以去公园散步，再到附近的书店坐坐。';
    if(text.includes(follow)){
      assert.equal(ctx.selectedMatter.matterId,actualMatter);
      return '上次清单里，春茶是 '+readCsv.rows[0][1]+'。';
    }
    if(text.includes(during))return '第二样是花束。';
    if(text.includes(headers)||text.includes(supply)||text.includes(fromFolder)){
      const original=text.includes(fromFolder);
      if(!original){assert.ok(text.includes(source)&&text.includes('春茶,29')&&text.includes('花束,38'))}
      if(text.includes(headers))return '表头是「物品」和「数量」。';
      if(!prev){
        if(original){
          const row=ctx.pendingDecisions.find(v=>v.action==='files');
          assert.ok(row);return call('task_reply',{index:row.index,quote:fromFolder});
        }
        assert.ok(ctx?.pendingSupply);
        assert.equal(ctx.pendingSupply.matterId,actualMatter);
        return call('task_supply_files',{});
      }
      const r=parse(body);
      assert.equal(r.status,'resolved');assert.deepEqual(r.supplied,[source]);
      receivedSupply=true;
      return original?'已找到原目录里的清单。':'清单已补齐，里面有春茶和花束。';
    }
    assert.ok(text.includes(goal),text.slice(-125));
    if(!prev)return call('task_create',{title:subject,topic:title,goal,outputPaths:[output],noTerminal:true});
    const r=parse(body);
    assert.ok(r.taskId&&r.sessionId);assert.deepEqual(r.waitingForInputs,[source]);
    taskId=r.taskId;workSession=r.sessionId;
    return '还差取货清单.csv。';
  }
  event.role='work';
  assert.ok(mayRun&&text.includes(source)&&text.includes(output),'Work ran before supply or without the original goal');
  assert.ok(!text.includes(supply)&&!text.includes(during)&&!text.includes(unrelated),'Private side question reached the execution instruction');
  if(!prev)return call('read',{path:source});
  const r=parse(body);
  if(prev.startsWith('rc51_read_')){
    assert.equal(r.content,data);assert.equal(r.sha256,sha256(data));
    const [header,...rows]=r.content.trim().split(/\r?\n/).map(s=>s.split(','));
    assert.deepEqual(header,['物品','数量']);
    readCsv={rows,total:rows.reduce((a,v)=>a+Number(v[1]),0)};
    assert.ok(Number.isFinite(readCsv.total));q.proof.calculated=readCsv;
    return call('write',{path:output,content:String(readCsv.total)},hold.promise);
  }
  assert.ok(allowWrite&&prev.startsWith('rc51_write_'));
  assert.equal(r.status,'applied');assert.equal(r.sha256,sha256(String(readCsv.total)));
  return '春茶和花束合计 '+readCsv.total+'，已保存到统计.txt。';
}

const leaked=/查看工作|查看执行记录|执行会话|助理工作台（高级功能）|查看分工|分工详情|已派工|已交给|转交给|任务面板|排查日志|托管会话|派发给|接管/;
async function journey(q){
  const {wait,btn,visible,input,shot,send,capture,check,delay,attempt}=q;
  const picked=join(q.out,source);writeFileSync(picked,data,{flag:'wx'});
  const chip=()=>visible('.pi-task-reference').first(),attachment=()=>visible('.pi-draft-chip').first();
  const main=()=>q.page.locator('.pi-manager-chat').first();
  const openRail=async()=>{
    if(!await visible('.pa-rail').count()&&await btn(/显示我的事项|显示助理工作台/).isVisible())await btn(/显示我的事项|显示助理工作台/).click();
  };
  const choose=async()=>{
    await openRail();
    const row=visible('.pa-matter__open').filter({hasText:/周末放映|取货统计/}).first();
    if(await row.isVisible())await row.click();
    else if(await visible('.pa-quote').first().isVisible())await visible('.pa-quote').first().click();
    else if(!await chip().isVisible())await visible('.pa-matter__open').first().click();
    await chip().waitFor();
  };
  const boundary=async(label)=>{
    const detail=await q.page.evaluate(()=>{
      const rail=document.querySelector('.pa-rail');
      const actions=rail?[...rail.querySelectorAll('button')].filter(e=>e.getClientRects().length).map(e=>e.getAttribute('aria-label')||e.title||e.innerText):[];
      const main=[...document.querySelectorAll('button,a')].filter(e=>e.getClientRects().length).map(e=>e.getAttribute('aria-label')||e.title||'').filter(Boolean);
      return {actions,main,text:document.body.innerText.slice(-3500)};
    });
    q.save(label+'-boundary',detail);
    const bad=[...detail.main,...detail.actions].filter(v=>leaked.test(v));
    check(label+' Personal 不显示执行入口和调度话术',!bad.length&&!leaked.test(detail.text),{bad,match:detail.text.match(leaked)?.[0]});
    check(label+' 工作台只读',detail.actions.length>0&&!detail.actions.some(t=>/新建事项|编辑事项|删除事项|提交决定|执行记录|重试任务|已补齐，继续/.test(t)),{actions:detail.actions});
  };
  try{
    await visible('.pi-assignment-project').first().click();await btn(/选择.*文件夹/).click();
    await q.page.waitForFunction(path=>[...document.querySelectorAll('button')].some(b=>b.title===path),q.project,{timeout:6000});
    await input().fill(initial);await shot('02a-draft');await send(undefined);
    await wait(async()=>taskId&&(await q.decisions()).some(d=>d.kind==='missing'),'one real missing decision',22000);await q.idle();
    const card=(await q.decisions()).find(d=>d.kind==='missing');actualMatter=card.matterId;
    await openRail();const before=await capture('02b-missing');
    check('02 唯一缺件决定，未开工',before.decisions.length===1&&before.tasks.length===1&&before.tasks[0].id===taskId&&!before.tasks[0].runs.length&&card.paths.length===1&&card.paths[0]===source&&readdirSync(q.project).length===0,{taskId,workSession,actualMatter});
    await boundary('02b');
    if(mode==='explicit'){
      await attempt('02 单条待办定位并主动引用',async()=>{
        const strip=visible('.pa-status-toggle').first();await strip.click();
        await chip().waitFor({timeout:1900});
        check('02 单条待办跳至同一事项',await visible('.pa-detail').first().isVisible()&&new RegExp(title+'|'+subject).test(await chip().innerText()));
      });
      if(await chip().isVisible())await visible('.pi-reference-remove').first().click();
      await send(unrelated,'公园散步');
      const other=await capture('09-unrelated');
      check('09 换题未核销决定或启动任务',other.decisions.length===1&&other.decisions[0].id===card.id&&other.tasks[0].runs.length===0&&!other.messages.filter(m=>m.role==='user').at(-1).ref&&readdirSync(q.project).length===0);
      await input().fill(headers);await choose();
      check('05 点事项不清空输入',await input().inputValue()===headers);
      await q.drop([picked]);await attachment().waitFor();await visible('.pi-chip-close').first().click();await attachment().waitFor({state:'hidden'});
      check('05 发送前可移除附件而保留引用',await chip().isVisible()&&await input().inputValue()===headers);
      await q.drop([picked]);await attachment().waitFor();await shot('05a-attachment');
      await send(undefined,'表头是');const h=await capture('05b-only-question');
      check('05 有引用且同名附件，仅答表头',h.decisions.length===1&&h.tasks[0].runs.length===0&&readdirSync(q.project).length===0&&h.messages.filter(m=>m.role==='user').at(-1).ref===actualMatter&&q.proof.events.at(-1).reference===actualMatter&&!q.proof.events.some(e=>e.response==='task_supply_files'));
      if(!await chip().isVisible())await choose();
    }else if(mode==='source')await choose();
    else if(await chip().isVisible())await visible('.pi-reference-remove').first().click();
    if(mode==='source'){writeFileSync(pathOf(q,source),data,{flag:'wx'});await input().fill(fromFolder)}
    else{
      if(mode==='auto')check('06 自动匹配前无主动引用',!await chip().isVisible());
      await q.drop([picked]);await attachment().waitFor();await input().fill(supply);
      check('01 发送前没有落盘',!existsSync(pathOf(q,source)));
    }
    await shot('01a-before-send');mayRun=true;await send(undefined);
    await wait(async()=>readCsv&&receivedSupply&&(await q.view()).session.status==='idle','original task read and supply resolved',25000);
    const held=await capture('01b-in-progress');
    check('01 补件仍是原任务，尚未写入不报完成',!held.decisions.length&&held.tasks.length===1&&held.tasks[0].session===workSession&&held.tasks[0].runs.length===1&&!held.reports.length&&!existsSync(pathOf(q,output))&&readFileSync(pathOf(q,source),'utf8')===data);
    if(mode==='explicit'){
      await send(during,'第二样是花束');
      check('10 独立任务运行中可先答新问题',!existsSync(pathOf(q,output))&&(await q.state()).tasks[0].runs.length===1);
      await shot('10d-interrupt');
    }
    allowWrite=true;hold.resolve();
    await wait(async()=>(await q.state()).reports.length===1,'one verified report',32000);
    await q.idle();await delay(500);
    const done=await capture('01c-done');
    const files=readdirSync(q.project).sort();
    const raw=readFileSync(pathOf(q,output),'utf8');
    for(const f of [source,output])copyFileSync(pathOf(q,f),join(q.out,'delivered-'+f));
    const tools=q.proof.events.map(e=>e.response);
    const count=v=>tools.filter(t=>t===v).length;
    check('01 同一任务只执行一次、写一次、验收一次并交付一份',done.stored===1&&done.tasks.length===1&&done.tasks[0].id===taskId&&done.tasks[0].status==='done'&&done.tasks[0].runs.length===1&&count('write')===1&&count('task_review')===1&&count('task_create')===1&&count(mode==='source'?'task_reply':'task_supply_files')===1&&raw===String(readCsv.total)&&raw==='67'&&files.length===2,{tools,files,raw,report:done.reports[0]});
    await boundary('01c');
    if(mode!=='explicit')return;
    await attempt('14 数字核对与只读原表',async()=>{
      const figure=visible('.pa-figure>button').first();await figure.waitFor();
      check('14 主对话显示本版交付 67',(await figure.innerText()).includes('67'));
      await figure.click();
      const reader=visible('[data-delivery-reader]').first();await reader.waitFor();
      await wait(async()=>/春茶/.test(await reader.innerText()),'source row');
      const text=await reader.innerText();await shot('14a-source');
      check('14 打开实际来源及核对限制',['春茶','花束','29','38','67','未逐行核对'].every(t=>text.includes(t)),{text:text.slice(0,440)});
    });
    if(await btn('关闭交付预览').isVisible())await btn('关闭交付预览').click();
    const draft='接下来问一下花束的数量，先不发。';await input().fill(draft);
    await attempt('15 U62 当前汇报定位',async()=>{
      if(!await visible('.pa-report').count())await btn('历史汇报').click();
      const rid=done.reports[0].id,hit=visible('.pa-report[data-report-id="'+rid+'"]').first();await hit.click();
      const located=visible('.pi-message-assistant[data-message-id="'+rid+'"]').first();await located.waitFor();
      await delay(350);
      const bound=await located.evaluate(e=>{const b=e.getBoundingClientRect(),a=e.closest('.pi-chat-scroll')?.getBoundingClientRect();return {id:e.dataset.messageId,y:b.top,top:a?.top,bottom:a?.bottom,visible:!!a&&b.bottom>a.top&&b.top<a.bottom}});
      check('15 精确回原消息并保留草稿',bound.visible&&bound.id===rid&&await input().inputValue()===draft,bound);await shot('15-original');
    });
    await attempt('19 Personal 搜索',()=>personalSearch(q));
    await attempt('16 Work 主动查阅',()=>checkWork(q,{taskId,workSession,actualMatter,picked,draft}));
    await attempt('16 授权查询与拒绝越权',()=>checkAccess(q,{taskId,workSession,actualMatter,done}));
    const prev=await q.state();
    await q.launch();await delay(900);
    const reopen=await capture('21a-reopen');
    check('21 重开不重复执行',reopen.stored===1&&reopen.requests===prev.requests&&JSON.stringify(reopen.reports)===JSON.stringify(prev.reports)&&JSON.stringify(reopen.tasks)===JSON.stringify(prev.tasks)&&readFileSync(pathOf(q,output),'utf8')===raw);
    if(await attachment().isVisible())await visible('.pi-chip-close').first().click();
    await choose();await send(follow,'春茶是 29');
    const end=await capture('21b-followup');
    if(process.argv.includes('--measure-personal'))await (await import('./personal-focus-measure.mjs')).measurePersonal(q,'P05-detail');
    check('21 追问只读，引用与版本不变',end.reports.length===1&&end.stored===1&&end.messages.filter(m=>m.role==='user').at(-1).ref===actualMatter&&JSON.stringify(end.effects)===JSON.stringify(reopen.effects)&&JSON.stringify(end.tasks)===JSON.stringify(reopen.tasks)&&q.proof.events.at(-1).response==='answer'&&readFileSync(pathOf(q,output),'utf8')===raw);
    await attempt('20 撤销项目读取',()=>checkRevoke(q));
  }finally{hold.resolve()}
}
await run('journey-'+mode,response,journey);
