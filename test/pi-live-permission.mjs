import assert from 'node:assert/strict';
import {existsSync,readFileSync,mkdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fixture,isolatedApp,eventually,tool} from './pi-desktop-fixture.mjs';
const baseline=process.argv[2]==='--before';
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT??'output/playwright',baseline?'old-approval':'live-approval');mkdirSync(out,{recursive:true});
const cases=[['逐项审批',baseline?'完全授权':'自动执行','automatic'],['逐项审批','智能审批','manual'],['智能审批','逐项审批','denied'],['逐项审批','智能审批','write'],['智能审批','逐项审批','retry']];
const server=await fixture((body,n)=>{
  const kind=cases[Math.floor(n/2)]?.[2];
  if(n%2)return kind==='denied'?'已取消本次操作。':'本轮已结束。';
  return kind==='write'?tool('write',{path:'memo.md',content:'计划已确认。'},'file_'+n):tool('run_shell',{command:`echo ${kind} >> actions.txt`},'shell_'+n);
});
const client=await isolatedApp(server,baseline?undefined:process.argv[2],{hidden:true});
const errors=[];
try{
 const {app,page}=await client.launch();page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1360,860));
 await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();
 const editor=page.getByRole('textbox',{name:'输入消息',exact:true});await editor.waitFor();
 const b=name=>page.getByRole('button',{name,exact:true});
 const snapshot=()=>page.evaluate(()=>window.friendPi.snapshot());
 const shot=name=>page.screenshot({path:join(out,name+'.png'),animations:'disabled',scale:'css'});
 const choose=async mode=>{const el=page.locator('.pi-permission-button').first();await el.waitFor();if((await el.innerText()).trim()!==mode){await el.click();await b(mode).click();await b('会话权限 · '+mode).waitFor();}};
 await page.evaluate(()=>window.friendPi.act({type:'settings',patch:{permission:'ask',desktop:{nextSentence:false,nextStepCard:false}}}));
 let id,workspace;const view=()=>page.evaluate(id=>window.friendPi.view(id),id);
 for(const [i,[from,to,kind]] of cases.entries()){
  await choose(from);
  await editor.fill(['在项目里记录一次测试操作','核对后执行第二条命令','取消本次写入','创建备忘录','切换审批方式后再确认'][i]);
  await page.locator('.pi-ordinary-chat .pi-send-button').click();
  const s=await eventually(async()=> (await snapshot()).sessions.find(s=>s.status==='waiting'),'未出现待审批状态',8000);
  assert(s.workspace.startsWith(client.root+sep));id=s.id;workspace=s.workspace;
  const req=(await view()).pending[0];assert.equal(req.kind,'approval');
  await b('批准本次').waitFor();await b('会话权限 · '+from).waitFor();
  if(!i)await shot('01-pending');
  await choose(to);
  const log=join(workspace,'actions.txt');
  if(baseline){await b('批准本次').click();await page.getByText(/操作的原始权限已变化/).first().waitFor();assert(!existsSync(log));await shot('02-stale');console.log('REPRODUCED stale approval, zero executions');break;}
  if(['manual','denied','retry'].includes(kind)){
    if(kind==='retry'){await choose('智能审批');await choose('逐项审批');}
    assert.equal((await view()).pending[0]?.id,req.id);await b(kind==='denied'?'拒绝':'批准本次').click();
  }
  await eventually(async()=>{const v=await view();return v.session.status==='idle'&&!v.pending.length&&server.requests.length===(i+1)*2;},'未完成 '+kind,10000);
  await b('批准本次').waitFor({state:'hidden'});assert.equal(await page.getByText(/操作的原始权限已变化/).count(),0);
  if(!i)await shot('02-resumed');
  const db=new DatabaseSync(join(client.data,'friend-pi.sqlite'),{readOnly:true});
  const rows=db.prepare('SELECT actor,approved FROM decisions WHERE sid=? AND id=?').all(id,req.id);db.close();
  assert.equal(rows.length,1);assert.equal(rows[0].actor,['automatic','write'].includes(kind)?'policy':'user');assert.equal(rows[0].approved,kind==='denied'?0:1);
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['automatic','manual','retry'].filter(k=>cases.slice(0,i+1).some(c=>c[2]===k)));
  if(kind==='write')assert.equal(readFileSync(join(workspace,'memo.md'),'utf8'),'计划已确认。');
  console.log('PASS',from,to,kind);
 }
 assert.deepEqual(errors,[]);assert.deepEqual(server.errors,[]);
}finally{await client.close();await server.close();}
