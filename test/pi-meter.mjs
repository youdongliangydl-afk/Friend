import {fixture,isolatedApp,eventually} from './pi-desktop-fixture.mjs';
import {mkdirSync,writeFileSync,copyFileSync,chmodSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT??'output/playwright','meter');mkdirSync(out,{recursive:true});
const server=await fixture(()=>{throw Error('no inference');});
const client=await isolatedApp(server,process.argv[2],{hidden:true});
const bin=join(client.root,'home','.local','bin');mkdirSync(bin,{recursive:true});
copyFileSync('test/fixtures/pi-mmx.cjs',join(bin,'mmx'));chmodSync(join(bin,'mmx'),0o700);
const scenario=(five,week)=>writeFileSync(join(bin,'scenario.json'),JSON.stringify({quota:{model_remains:[{model_name:'general',current_interval_status:1,current_weekly_status:1,current_interval_remaining_percent:five,current_weekly_remaining_percent:week,end_time:Date.now()+17940000,weekly_end_time:Date.now()+514800000}]}}));
try{
 const {page,app}=await client.launch();page.setDefaultTimeout(6000);
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1440,900));
 await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();
 const act=action=>page.evaluate(a=>window.friendPi.act({type:'account',...a}),action);
 const meter=page.locator('.fm-trigger'); assert.equal(await meter.count(),0);
 let previous;
 for(const [five,week] of [[100,51],[52,93],[12,8]]){
  scenario(five,week);
  const attempt='read'+five;
  const login=await act({op:'begin',method:'mmx',attempt,route:{provider:'minimax-cn',region:'国内站',baseUrl:'https://api.minimax.cn/anthropic',api:'anthropic-messages',label:'MiniMax'},replace:previous});
  assert.equal(login.account?.method,'mmx',login.message);
  const saved=await act({op:'save',attempt,models:[{model:'MiniMax-M4'}],work:'MiniMax-M4'});
  assert.ok(saved.account,saved.message); previous=saved.account.accountId;
  await eventually(async()=>await meter.count()===1&&(await meter.getAttribute('aria-label')).includes('剩余 '+week+'%'),'余额未同步',7000);
  await meter.hover();await page.locator('.fm-pop').waitFor();await page.waitForTimeout(700);
  assert.match(await page.locator('.fm-pop').innerText(),new RegExp('剩余 '+five+'%'));
  assert.equal(await meter.locator('.fm-arc').getAttribute('stroke-dasharray'),five+' 100');
  await page.screenshot({path:join(out,'meter-'+five+'.png'),clip:{x:0,y:607,width:300,height:293},scale:'device'});
  await page.mouse.move(500,380);await page.locator('.fm-pop').waitFor({state:'hidden'});
  console.log('BALANCE',five,week);
 }
 await act({op:'disconnect',accountId:previous,confirmed:true});await meter.waitFor({state:'detached'});
 assert.equal(server.requests.length,0);assert(!readFileSync(join(bin,'calls.jsonl'),'utf8').includes('text chat'));
}finally{await client.close();await server.close();}
