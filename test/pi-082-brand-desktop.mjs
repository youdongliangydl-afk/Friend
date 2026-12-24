import assert from 'node:assert/strict';
import { join, resolve, dirname } from 'node:path';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { fixture, isolatedApp, repo, eventually } from './pi-desktop-fixture.mjs';

const exe=process.argv[2];
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright','brand');
mkdirSync(out,{recursive:true});
const dist=exe?resolve(dirname(exe),'../Resources/app/dist-pi'):join(repo,'dist-pi');
const {sourceSha256}=JSON.parse(readFileSync(join(dist,'build-info.json')));
const mark=readFileSync(join(dist,'friend.svg'),'utf8');
assert.equal(mark,readFileSync(join(repo,'build/icon.svg'),'utf8'));
assert.deepEqual([...new Set(mark.match(/#[a-f0-9]+/gi))].sort(),['#000','#fff']);
const server=await fixture(()=> 'Friend 已就绪');
const report={sourceSha256,passed:false,errors:[]};
async function check(start) {
  const client=await isolatedApp(server,exe,{environmentModel:!start,hidden:true});
  try {
    const {app,page}=await client.launch();
    const info=await app.evaluate(({app,BrowserWindow})=>({
      hidden:BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused()),
      name:app.name,version:app.getVersion(),
    }));
    assert(info.hidden);
    assert.equal(info.name,'Friend');
    assert.equal(await page.title(),'Friend');
    assert(existsSync(join(client.data,'friend-pi.sqlite')));
    report.client=info;
    page.on('pageerror',err=>report.errors.push(err.message));
    const shot=async name=>{
      await page.evaluate(()=>document.fonts.ready.then(()=>true));
      assert.doesNotMatch(await page.locator('body').innerText(), /Forest|松树/);
      await page.screenshot({path:join(out,name+'.png'),animations:'disabled',scale:'css'});
    };
    const ready=async selector=>{
      await page.locator(selector).first().waitFor();
      await eventually(()=>page.locator(selector).first().evaluate(img=>img.complete&&img.naturalWidth===1024),'矢量图标');
    };
    if(start) {
      await ready('.pi-connect-brand img');
      await shot('connect');
    } else {
      await ready('.pi-sidebar-brand img');
      await page.getByRole('button',{name:'新建会话',exact:true}).first().click();
      const field=page.getByRole('textbox',{name:'输入消息',exact:true}).first();
      await field.waitFor();
      await shot('welcome');
      await field.fill('测试这条消息');
      await field.press('Enter');
      await page.getByText('Friend 已就绪',{exact:true}).first().waitFor();
      assert.match(JSON.stringify(server.requests[0].body.messages[0]),/Friend/);
      await shot('chat');
      await page.locator('.pi-sidebar-settings').first().click();
      const about=page.locator('.pi-about-brand');
      await about.scrollIntoViewIfNeeded();
      await ready('.pi-about-brand img');
      assert.equal((await about.innerText()).trim(),'Friend');
      await shot('settings');
    }
  } finally {await client.close();}
}
try{
 await check(true);
 await check(false);
 assert.deepEqual(report.errors,[]);
 report.passed=true;
}finally{
 writeFileSync(join(out,'result.json'),JSON.stringify(report,null,2));
 await server.close();
}