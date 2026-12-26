// Draft references and explicit local picks share one chip only for the same project path.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.env.FRIEND_TEST_CANDIDATE;
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'draft-project-reference');
mkdirSync(out, {recursive:true});
const {sourceSha256} = JSON.parse(readFileSync(join(build,'build-info.json'),'utf8'));
const proof = {passed:false, sourceSha256, fixtureModel:true, checks:[], screens:[], errors:[]};
const endpoint = await fixture(()=>'已读取两份不同来源的资料。');
const client = await isolatedApp(endpoint, exe, {hidden:true});
try {
  const {app,page}=await client.launch();
  page.on('pageerror', e=>proof.errors.push(e.message));
  const button = label=>page.getByRole('button',{name:label,exact:true});
  const chat=page.locator('.pi-ordinary-chat').first();
  const input=chat.getByRole('textbox',{name:'输入消息',exact:true});
  const chips=chat.locator('.pi-draft-chip');
  const shot=async name=>{
    await page.screenshot({path:join(out,name),animations:'disabled',scale:'css'});
    proof.screens.push(name);
  };
  await input.waitFor();
  const session=await eventually(async()=>(await page.evaluate(()=>window.friendPi.snapshot())).sessions.find(s=>s.kind==='chat'),'初始会话不可见');
  const file='同名会议资料.md';
  const local=join(session.workspace,file), other=join(client.root,file);
  writeFileSync(local,'项目原件 MINT_12839');
  writeFileSync(other,'另一份资料 IRIS_51384');
  const mention=async()=>{
    await input.fill('@同名会议');
    const picker=chat.getByRole('listbox',{name:'选择引用',exact:true});
    await picker.getByRole('option').filter({hasText:file}).first().click();
    await picker.waitFor({state:'hidden'});
  };
  const pick=async paths=>{
    await app.evaluate(({dialog},files)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:files});
    },paths);
    await button('添加附件与工作模式').click();
    await button('添加本地文件').click();
    await eventually(async()=>!!(await chips.evaluateAll(nodes=>nodes.some(n=>n.title.startsWith('/')))),'未取得系统选择的附件');
  };
  const another=join(client.root,'另一个项目');
  mkdirSync(another);
  writeFileSync(join(another,file),'不同目录 INDIGO_197');
  await button('Personal Agent').click();
  await button('主对话').click();
  const manager=page.locator('.pi-manager-chat').first();
  const selectProject=async path=>{
    await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]})},path);
    await button('委派项目').click();
    await button('选择项目文件夹').click();
    await eventually(async()=> (await button('委派项目').getAttribute('title'))===path,'无法选择委派项目');
  };
  await selectProject(session.workspace);
  await manager.getByRole('textbox',{name:'输入消息',exact:true}).fill('@同名会议');
  await manager.getByRole('option').filter({hasText:file}).first().click();
  await manager.locator('.pi-draft-chip').waitFor();
  await selectProject(another);
  await eventually(async()=> (await manager.locator('.pi-restored-attachments').count())===1,'项目切换不应把引用静默改绑至同名文件',3000);
  await shot('00-project-change.png');
  assert.equal(await manager.locator('.pi-draft-chip').count(),0);
  const owner=(await page.evaluate(()=>window.friendPi.snapshot())).assistantId;
  await assert.rejects(page.evaluate(({owner,file,root})=>window.friendPi.act({
    type:'send',id:owner,text:'旧窗口中的消息',attachments:[file],attachmentProject:root,
  }),{owner,file,root:session.workspace}),/项目已切换/);
  assert.equal(endpoint.requests.length,0);
  await button('移除附件记录').click();
  proof.checks.push('切换委派目录后，原项目引用需要重新选择，不会自动换成另一个同名文件。');
  await button('Work Agent').click();
  await input.waitFor();
  await mention();
  assert.equal(await chips.count(),1);
  await pick([local,other]);
  await eventually(async()=> (await chips.count())>=2,'系统选择的附件没有显示');
  await shot('01-two-origins.png');
  assert.equal(await chips.count(),2,'同一份资料经项目引用和选择器重复出现');
  await chips.first().locator('button.pi-chip-close').click();
  await chips.first().locator('button.pi-chip-close').click();
  await pick([local,other]);
  await mention();
  assert.equal(await chips.count(),2,'反向添加产生重复附件');
  assert.equal(endpoint.requests.length,0);
  proof.checks.push('项目引用和文件选择的顺序不影响去重，不同目录的同名资料仍保留。未发送前无主模型请求。');
  await input.fill('请比较同名的两份资料。');
  await input.press('Enter');
  await endpoint.waitFor(body=>['MINT_12839','IRIS_51384'].every(v=>JSON.stringify(body).includes(v)),'两份资料未进入同一请求');
  const view=await eventually(async()=>{
    const v=await page.evaluate(id=>window.friendPi.view(id),session.id);
    return v.session.status==='idle' && v.messages.some(m=>m.role==='assistant') && v;
  },'会话未结束');
  const users=view.messages.filter(m=>m.role==='user');
  assert.equal(users.length,1);
  assert.equal(users[0].materials.length,2);
  assert.equal(endpoint.requests.length,1);
  assert.equal(await chips.count(),0);
  await shot('02-sent.png');
  proof.checks.push('只交办一次，两个同名来源都被保留，每份资料只进入一次。');
  assert.deepEqual(proof.errors,[]);
  proof.passed=true;
} catch (error) {
  proof.errors.push(String(error.stack ?? error).slice(0,800));
  throw error;
} finally {
  writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2)+'\n');
  await client.close();
  await endpoint.close();
}
