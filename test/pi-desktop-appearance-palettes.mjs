// Run with a fresh FRIEND_PI_TEST_OUTPUT and --preview, or a verified
// FRIEND_QA_BINDING and FRIEND_TEST_CANDIDATE. No existing profile or device.
import { run } from './rc51-qa-harness.mjs';
await run('integrated-appearance',()=>{throw Error('no model needed')},async q=>{
 const {btn,check,wait,shot,delay}=q;
 const expect=async(period,key)=>{
   await q.page.waitForFunction(([d,c])=>document.documentElement.dataset.appearancePeriod===d&&document.documentElement.dataset.appearanceStyle===c,[period,key],{polling:70});
   await delay(90)
 };
 const settings=async()=>{
   await btn('设置').click();
   await q.page.locator('.pref-nav').getByRole('button',{name:'外观',exact:true}).click();
   await q.page.locator('.appearance-settings').waitFor();
   await q.page.getByText('更多配色与字体',{exact:true}).click();
 };
 const select=async(period,key)=>{
   const b=btn(period+' · '+key);await b.click();
   await wait(async()=>await b.getAttribute('aria-pressed')==='true'&&await b.isEnabled(),'choice '+key);await delay(90)
 };
 const back=async()=>{await q.page.locator('.pref-back').click();await delay(250)};
 const on=key=>btn(key).getAttribute('aria-pressed');
 const measure=async(name,sels)=>{
  const result=await q.page.evaluate(sels=>{
   const style=getComputedStyle(document.documentElement),period=document.documentElement.dataset.appearancePeriod;
   const colors=Object.fromEntries(['paper','ink','accent','action','onAction','brand','card','panel','surface','line'].map(k=>[k,style.getPropertyValue('--pi-'+k).trim()]));
   let problem=[];
   const ctrls=sels.flatMap(s=>[...document.querySelectorAll(s)].filter(x=>x.checkVisibility({opacityProperty:true,visibilityProperty:true})).map(el=>{
     const b=el.getBoundingClientRect(),title=el.getAttribute('aria-label')||el.title||el.innerText?.trim().slice(0,20)||s;
     const x=b.x+b.width/2,y=b.y+b.height/2;
     const top=document.elementFromPoint(x,y),hit=!!top&&el.contains(top);
     const css=getComputedStyle(el);
     if(!hit||b.width<1||b.height<1||b.x<0||b.y<0||b.right>innerWidth+1||b.bottom>innerHeight+1)problem.push(title);
     return {title,rect:[b.x,b.y,b.width,b.height],hit,blockedBy:hit?'':top?.className,color:css.color,fill:css.backgroundColor};
   }));
   return {period,colors,ctrls,problem,width:innerWidth,height:innerHeight,overflow:document.body.scrollWidth-innerWidth,voice:document.querySelectorAll('.pv-dial,.pv-bar,.pv-live-badge').length};
  },sels);
  q.save(name,result);
  check(name+' 控件中心可点，窗口无横向溢出',result.ctrls.length>0&&!result.problem.length&&result.overflow<=1,result);
  await shot(name);
  return result
 };
 const entry=['.pv-dial','.doro-voice-mic','.pi-manager-chat .pi-send-button'];
 const fit=(r)=>{
  const dial=r.ctrls.find(x=>x.title==='语音通话');
  const rgb=s=>'rgb('+[1,3,5].map(i=>parseInt(s.slice(i,i+2),16)).join(', ')+')';
  return dial&&dial.fill===rgb(r.colors.action)&&dial.color===rgb(r.colors.onAction);
 };
 await expect('light','air');const b=await measure('01-paper',entry);
 check('默认轻透蓝上的语音通话使用当前主题按钮',fit(b),b);
 await q.input().fill('今天要核对的资料');
 await settings();
 const savedTheme=()=>q.page.evaluate(async()=>{
   const {theme,lightPalette,darkPalette}=(await window.friendPi.snapshot()).settings.desktop??{};
   return JSON.stringify({theme,lightPalette,darkPalette});
 });
 const saved=await savedTheme();
 await btn('试用夜航').click();await expect('dark','night');
 check('预览夜航没有落盘',await savedTheme()===saved);
 await btn('外观').click();await btn('试用松间').click();await expect('light','pine');
 await btn('外观').click();await btn('试用鸢尾').click();await expect('light','iris');
 await btn('还原').click();await expect('light','air');
 check('连续试用后回到原主题并保留输入',await savedTheme()===saved&&(await q.input().inputValue())==='今天要核对的资料');
 await settings();await btn('试用夜航').click();await expect('dark','night');
 await btn('保留').click();await q.page.locator('.appearance-feedback').waitFor();
 const placement=await q.page.evaluate(()=>{
   const feedback=document.querySelector('.appearance-feedback').getBoundingClientRect();
   const composer=document.querySelector('.pi-composer').getBoundingClientRect();
   return {bottom:feedback.bottom,top:composer.top};
 });
 check('保留外观写入偏好，短提示避开输入工具行',placement.bottom<placement.top&&(await savedTheme())!==saved,placement);
 await settings();await btn('跟随系统').click();await expect('light','air');
 await select('夜间','松绿');await expect('light','air');
 await select('日间','燕麦');await expect('light','sand');
 await shot('02-select');await back();
 const s=await measure('03-sand',entry);
 check('切日间配色后，输入区仍有原草稿',fit(s)&&(await q.input().inputValue())==='今天要核对的资料',s);
 await q.page.emulateMedia({colorScheme:'dark'});await expect('dark','jade');
 const j=await measure('04-jade',entry);
 check('跟随系统改为松绿，主题与已选日间互不覆盖',fit(j)&&s.colors.paper!==j.colors.paper,j);
 await q.page.setViewportSize({width:1040,height:745});await delay(220);await measure('05-slim',entry);
 await btn('语音通话').click();await btn('暂不开启').waitFor();
 await measure('06-notice',['.pv-notice button']);await btn('暂不开启').click();
 check('签名原件只走主动开启前的说明，未点开始通话',await q.page.locator('.pv-bar').count()===0);
 await settings();await btn('深色模式').click();await expect('dark','jade');
 await wait(async()=>await btn('深色模式').isEnabled(),'saved');
 await back();await q.launch();
 await expect('dark','jade');const re=await measure('07-reopen',entry);
 check('重开客户端，固定夜间松绿仍生效',fit(re)&&re.colors.paper===j.colors.paper);
 await settings();
 check('重开后日夜选项均保留',await on('日间 · 燕麦')==='true'&&await on('夜间 · 松绿')==='true');
 await btn('跟随系统').click();await expect('light','sand');
 await select('日间','清透蓝');await expect('light','blue');await back();
 const blue=await measure('08-blue',entry);check('原清透蓝仍可按需选用',fit(blue)&&blue.colors.paper!==s.colors.paper,blue);
 await btn('Work Agent').click();await delay(450);
 await shot('09-work');
 check('切换到 Work，Personal 的语音控件不占位置',await q.page.locator('.pv-dial,.pv-bar,.pv-live-badge').count()===0);
 await btn('Personal Agent').click();await q.input().waitFor();
 check('返回 Personal 只出现一个通话入口',await q.page.locator('.pv-dial').count()===1);
 check('无额外模型请求',q.service.requests.length===0);
});
