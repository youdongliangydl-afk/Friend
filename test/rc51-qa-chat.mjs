// RC51 U01, scroll anchoring, cross-workspace return. All prompts hit a loopback fixture.
import { deferred, lastUser } from './pi-desktop-fixture.mjs';
import { run } from './rc51-qa-harness.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const hold=deferred(), answerGate=deferred();
const long='周末放映座位安排\n\n'+Array.from({length:26},(_,i)=>'第 '+(i+1)+' 排。先摆放座椅，再查看过道和紧急出口是否畅通。').join('\n\n');
const follow='两项数量相差 9。';
await run('chat', (q,body,i,op)=>{
  const text=lastUser(body);op.input=text.slice(-140);
  if(text.includes('先核对安排'))return {content:'已核对完毕。',hold:hold.promise};
  if(text.includes('继续整理'))return long;
  if(text.includes('数量相差'))return {content:follow,hold:answerGate.promise};
  if(text.includes('哪一排'))return '从第一排开始。';
  throw Error('Unexpected chat input: '+text.slice(-65));
}, async q=>{
  const {page,wait,btn,visible,input,send,shot,check,delay}=q;
  const src=join(q.out,'取货清单.csv');
  writeFileSync(src,'物品,数量\n春茶,29\n花束,38',{flag:'wx'});
  const geometry=async()=>visible('.pi-chat-scroll').first().evaluate(el=>{
    const b=el.getBoundingClientRect(),messages=[...el.querySelectorAll('.pi-message-assistant')];
    const last=messages.at(-1), t=last?.getBoundingClientRect();
    const pos=[...el.querySelectorAll('p')].find(a=>a.getBoundingClientRect().top>b.top+4)?.textContent;
    const visible=t&&t.top>=b.top-2&&t.bottom<=b.bottom+2&&last.contains(document.elementFromPoint(t.x+t.width/2,t.y+t.height/2));
    return {scroll:el.scrollTop,remaining:el.scrollHeight-el.scrollTop-el.clientHeight,pos,latest:last?.innerText?.slice(-60),visible:!!visible,width:b.width,height:b.height};
  });
  const theme=()=>page.locator('.pi-app').evaluate(e=>({app:getComputedStyle(e).backgroundColor,body:getComputedStyle(document.body).backgroundColor,dark:matchMedia('(prefers-color-scheme: dark)').matches}));
  try{
    await send('先核对安排，稍后告诉我。');
    const stop=visible('.pi-stop-button').first(),sendButton=visible('.pi-send-button').first();
    await stop.waitFor();
    const base=await stop.boundingBox(),shell=()=>visible('.pi-stop-button,.pi-send-button');
    const mode=async(name,locator)=>{
      await locator.waitFor();
      const rect=await locator.boundingBox(),all=await shell().count();
      check(name,all===1&&Math.abs(rect.x-base.x)<=1&&Math.abs(rect.y+rect.height-base.y-base.height)<=1&&rect.width===base.width&&rect.height===base.height,{rect,base,all});
    };
    await shot('10a-stop');await mode('10 空输入显示唯一停止',stop);
    await input().fill('　 ');await mode('10 只有空格仍可停止',stop);
    await input().fill('草稿待发送');await mode('10 非空输入原位发送',sendButton);await shot('10b-send');
    await input().fill('');await q.drop([src]);await visible('.pi-draft-chip').first().waitFor();
    await mode('10 仅附件也可发送',sendButton);await shot('10c-file');
    await visible('.pi-draft-chip button').last().click();
    await mode('10 移除附件恢复停止',stop);
    await stop.click();await wait(async()=>['interrupted','idle'].includes((await q.view()).session.status),'explicit stop settled');
    check('11 停止后未继续接收旧答复',(await q.view()).messages.every(m=>m.text!=='已核对完毕。')&&q.service.requests.length===1);
    hold.resolve();
    await send('继续整理，列出每一排的放映座位准备计划。','第 26 排');
    await delay(350);await shot('11-after-stop');
    await wait(async()=>(await geometry()).remaining<30,'long conversation should be following latest');
    const g0=await geometry();
    check('11 主动发新要求后可再次回答',g0.latest?.includes('第 26 排')&&q.service.requests.length===2,g0);
    await send('两项数量相差多少？');
    await stop.waitFor();
    const b=await visible('.pi-chat-scroll').first().boundingBox();
    await page.mouse.move(b.x+b.width*.45,b.y+b.height*.45);
    await page.mouse.wheel(0,-625);await wait(async()=>(await geometry()).remaining>120,'manual scroll');await delay(260);
    const before=await geometry();await shot('23a-reading');
    answerGate.resolve();await q.idle(follow);await delay(500);
    const after=await geometry();
    const jump=visible('.pi-jump-latest').first();
    await shot('23b-unread');
    check('23 上翻期间新答复不抢视口',before.pos===after.pos&&Math.abs(before.scroll-after.scroll)<3&&after.remaining>110,{before,after});
    check('23 新消息有可见返回入口',await jump.isVisible()&&await jump.evaluate(e=>e.classList.contains('has-new'))&&/回到最新/.test(await jump.getAttribute('aria-label')??''),{text:await jump.innerText().catch(()=>'')});
    const draft='这个问题还没有发送。';
    await input().fill(draft);await q.drop([src]);await visible('.pi-draft-chip').first().waitFor();await delay(250);
    const previous=await geometry(),n=q.service.requests.length;
    await btn('Work Agent').click();await delay(390);await shot('18-work');
    await btn(/^Personal Agent/).click();await input().waitFor();await delay(490);
    const back=await geometry();
    check('16 Work 往返保留未发草稿附件和阅读位置',await input().inputValue()===draft&&(await visible('.pi-draft-chip').count())===1&&q.service.requests.length===n&&previous.pos===back.pos&&Math.abs(previous.scroll-back.scroll)<5,{previous,back});
    await shot('16-personal-return');
    if(await jump.isVisible())await jump.click();
    await delay(360);
    const latest=await geometry();
    check('23 回到最新后可读真实新答复',latest.remaining<5&&latest.latest?.includes(follow)&&latest.visible,latest);
    if(await visible('.pi-draft-chip').count())await visible('.pi-draft-chip button').last().click();
    await send('从哪一排开始？','从第一排开始。');await delay(760);
    const last=await geometry();
    check('23 底部发问后自动跟随且答复可读',last.visible&&last.latest?.includes('第一排')&&last.remaining<5,last);
    const light=await theme();await page.emulateMedia({colorScheme:'dark'});await delay(500);
    const dark=await theme();await shot('18-night');
    await page.emulateMedia({colorScheme:'light'});await delay(360);const again=await theme();await shot('18-day');
    check('18 主题切换改变客户端颜色并能恢复',dark.dark&&!light.dark&&dark.app!==light.app&&light.app===again.app,{light,dark,again});
    const s=await q.capture('chat-end',{screen:false});
    check('聊天未触发任务或实际写入',!s.tasks.length&&!s.effects.length&&!s.reports.length);
  }finally{hold.resolve();answerGate.resolve()}
});
