// Run with a fresh FRIEND_PI_TEST_OUTPUT and --preview, or a verified
// FRIEND_QA_BINDING and FRIEND_TEST_CANDIDATE. No existing profile or device.
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import { run } from './rc51-qa-harness.mjs';
const require=createRequire(import.meta.url);
const {createCanvas}=require('@napi-rs/canvas');
await run('appearance-restoration',()=>{throw Error('no model needed')},async q=>{
 const {btn,check,wait,shot,delay}=q;
 const home=async()=>{await q.page.locator('.pref-back').click();await delay(300)};
 const settings=async()=>{await btn('设置').click();await q.page.locator('.pref-nav').getByRole('button',{name:'外观',exact:true}).click();await q.page.locator('.appearance-settings').waitFor();await q.page.getByText('更多配色与字体',{exact:true}).click()};
 const set=async(label)=>{const b=btn(label);await b.click();await wait(async()=>await b.isEnabled()&&(await b.getAttribute('aria-pressed'))==='true','picked '+label)};
 const pick=async(day,theme)=>set(day+' · '+theme);
 const expect=async(day,key)=>await q.page.waitForFunction(([d,c])=>document.documentElement.dataset.appearancePeriod===d&&document.documentElement.dataset.appearanceStyle===c,[day,key],{polling:50});
 const color=()=>q.page.evaluate(()=>document.documentElement.style.getPropertyValue('--pi-paper').toUpperCase());
 const wallpaper=async()=>{
  const r=await q.page.evaluate(()=>{const root=document.documentElement;return {flag:root.dataset.wallpaper,image:root.style.getPropertyValue('--wallpaper-image'),position:root.style.getPropertyValue('--wallpaper-position')}});
  return {displayed:r.flag==='true'&&r.image.includes('image/jpeg'),hash:createHash('sha256').update(r.image).digest('hex'),position:r.position};
 };
 const edit=async value=>{const bg=q.page.getByRole('textbox',{name:'背景色',exact:true});await bg.fill(value);await bg.press('Enter');await wait(async()=>await color()===value,'saved '+value)};
 const flip=async dark=>{await q.page.emulateMedia({colorScheme:dark?'dark':'light'});await delay(180)};
 const sample=async label=>{
   const result=await q.page.evaluate(()=>{
    const take=['.pi-sidebar','.pi-manager-chat','.pi-composer','.pv-dial','.pa-rail','.pi-send-button','.pi-message-user .pi-message-body'];
    const chips=take.map(s=>[s,document.querySelector(s)]).filter(([,e])=>e?.getClientRects().length).map(([k,el])=>{
      const st=getComputedStyle(el);return {k,fg:st.color,fill:st.backgroundColor,border:st.borderTopColor}
    });
    const root=document.documentElement;
    return {style:root.dataset.appearanceStyle,period:root.dataset.appearancePeriod,chips,paper:root.style.getPropertyValue('--pi-paper')};
   });
   q.save(label,result);await shot(label);return result;
 };
 await flip(true);await expect('light','air');
 check('新资料即使系统已为夜间，也从轻透蓝开始',await color()==='#FFFFFF');
 await settings();await set('跟随系统');await expect('dark','night');
 await pick('夜间','石墨');await expect('dark','neutral');await home();
 const black=await sample('01-graphite');
 const gray=s=>{const m=s.match(/^rgba?\((\d+), (\d+), (\d+)/);return !m||m[1]===m[2]&&m[2]===m[3]};
 check('原有石墨配色仍可切换，核心背景与按钮中性灰',black.paper==='#1d1d1d'&&black.chips.length>=3&&black.chips.every(v=>gray(v.fill)),black);
 await settings();await pick('夜间','深海蓝');await expect('dark','blue');await home();const dark=await sample('02-deepblue');
 check('深海蓝生效，与石墨不同',dark.paper!==black.paper&&dark.chips.some(v=>!gray(v.fill)));
 await settings();await pick('夜间','自定义');await edit('#202525');
 await flip(false);await expect('light','air');await pick('日间','自定义');await edit('#FCF5E2');
 await home();await sample('03-custom-day');await flip(true);await expect('dark','custom');check('独立夜间色值',await color()==='#202525');
 await sample('04-custom-night');
 const canvas=createCanvas(1280,760),ctx=canvas.getContext('2d');
 const g=ctx.createLinearGradient(0,0,1280,760);g.addColorStop(0,'#334740');g.addColorStop(1,'#849080');
 ctx.fillStyle=g;ctx.fillRect(0,0,1280,760);ctx.fillStyle='#c1b38c';ctx.beginPath();ctx.arc(950,210,82,0,2*Math.PI);ctx.fill();
 const file=join(q.client.workspace,'wallpaper-fixture.png');writeFileSync(file,canvas.toBuffer('image/png'));
 await q.app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},file);
 await settings();await q.page.getByText('高级设置',{exact:true}).click();
 await btn('选择本地图片').click();await btn('保留').click();await q.page.locator('.appearance-feedback').waitFor();
 const first=await wallpaper();check('合成壁纸通过原有保存服务生效',first.displayed,first);await sample('05-wallpaper');
 await settings();await btn('恢复推荐配色').click();await expect('dark','night');await home();await sample('06-night-preserved');
 check('恢复推荐样式不改变壁纸内容和位置',JSON.stringify(await wallpaper())===JSON.stringify(first));
 await q.launch();await expect('light','air');
 const re=await wallpaper();check('客户端重开仍保留原壁纸',re.displayed&&re.hash===first.hash&&re.position===first.position,re);
 await settings();await pick('日间','自定义');await expect('light','custom');check('恢复推荐后重新选择日间自定义值仍在',await color()==='#FCF5E2');
 await pick('夜间','自定义');await flip(true);await expect('dark','custom');check('夜间自定义值同样保留',await color()==='#202525');
 await home();await sample('07-reopened');
 check('全程未发出模型请求',q.service.requests.length===0);
});
