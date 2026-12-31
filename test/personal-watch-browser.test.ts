// Offline renderer, ephemeral browser profile and a synthetic projected view.
// No source, preference, host, network, or model is available to this fixture.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_WATCH_EVIDENCE;

test('watch cards keep previews inert, submit exact versions, and separate one-off access from continued work', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 60_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    loader: { '.svg': 'dataurl' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {WatchConversation, WatchRevision} from './WatchResult';
      import {WatchMatter} from './PersonalWatch';
      import {PersonalFollowups} from './PersonalContinuity';
      import {usePreparationGallery} from './preparation-gallery';
      import './personal-watch.css';
      import './app.css';
      import './app-chat.css';
      import './personal-air.css';
      import './message-reading.css';
      import './personal-evolution.css';
      import './personal-receipts.css';
      import './companion-pages.css';
      const now = Date.now(), deadline = now + 86400000;
      const calls = window.calls = [];
      const sample = { watchId:'follow', state:'ready', id:'draft', version:1, expires:deadline,
        source:'报名表', sessionId:'s', title:'询问草稿', body:'一份草稿' };
      const seats = {id:'notice',kind:'change',at:now,summary:'此结论不重复显示',
        evidence:[{title:'报名表',quote:'参与 32 人',at:now},{title:'场地说明',quote:'原定场地座位 24 个',at:now}],
        comparison:{kind:'seats',current:32,limit:24,label:'周六 14:00　·　读书会',unit:'个座位',details:'B 厅能坐 40 人，周六档期还没确认。'},
        drafts:[sample,{...sample,id:'other',title:'候补名单',body:'甲\\n乙\\n丙\\n完整的最后一条'}]};
      const reply = {id:'answer',kind:'reply',at:now,summary:'用户回复有空，还没有预订。',
        evidence:[{title:'联络人',at:now,quote:'还请确认',original:'完整回信，请在今天 18:00 前确认。'}],
        drafts:[{...sample,title:'回复草稿'}]};
      const watch = {id:'follow',anchor:'request',title:'请持续关注报名资料',state:'active',version:4,created:now,deadline,
        targets:[{kind:'calendar',object:'活动日历'}]};
      const prefs = {modelId:'model',proactive:true,monthlyLimit:100,modelGrants:{model:['apps','chat']},
        grants:{calendar:{watch:true,enabled:true,scope:'活动日历'}}};
      const base = {owner:'self',revision:1,profiles:[{id:'model',identity:'model'}],used:64,prefs,alerts:[],preparations:[]};
      const run = async command => {
        calls.push(command);
        const updated = structuredClone(window.current);
        const subject = updated.watches[0];
        if(command.op==='watchCreate') updated.watches=[{...watch,...command}];
        if(command.op==='adopt'){
          const item=subject.result.drafts.find(d=>d.id===command.id);
          item.state='adopted';item.version++;
        }
        if(command.op==='revise'){
          const item=subject.result.drafts.find(d=>d.id===command.id);
          subject.archived=[{...item}]; item.body='已改为短版';item.version++;
        }
        if(command.op==='ignore') subject.result.drafts=subject.result.drafts.filter(d=>d.id!==command.id);
        window.replace(updated);
        return updated;
      };
      const once = {id:'one',token:'token',matterId:'matter',title:'跟进人数',project:'资料夹',
        status:'proposed',at:now+30000,expiresAt:deadline,createdAt:now,comparisons:[],
        sources:[{label:'人数',path:'出席.csv',basis:'有效行'}]};
      function Fixture({page}) {
        const selected = {...watch,result:page==='reply'?reply:seats};
        if(page==='paused') Object.assign(selected,{state:'paused',reason:'本机离线',lastChecked:now});
        const [view,setView] = useState({...base,watches:page==='ask'?[]:[selected]});
        const [edit,revise] = useState();
        const [plan,setPlan] = useState(once);
        window.replace=setView; window.current=view;
        const gallery = usePreparationGallery(view,run);
        const card=page==='ask'
          ? {id:'ask',at:now,type:'ask',title:watch.title,
            request:{anchor:watch.anchor,title:watch.title,deadline,created:now,owner:'self'}}
          : {id:'card',at:now,type:'result',watch:view.watches[0]};
        if(page==='once')return <div className="watch-once">
          <PersonalFollowups inline ownerId="self" plans={[plan]} selected={plan.id} show={()=>{}}
            submit={async cmd=>{calls.push(cmd);setPlan({...plan,token:'next',status:cmd.op==='confirm'?'scheduled':'revoked'})}}/>
        </div>;
        if(page==='paused'||page==='active')return <WatchMatter watch={selected} view={view} run={run} onSettings={()=>calls.push('settings')}/>;
        return <>
          <WatchConversation card={card} view={view} run={run} gallery={gallery}
            settings={()=>{}} close={()=>{}} once={targets=>calls.push({once:targets})}
            onOpen={()=>{}} revise={revise}/>
          {edit && <WatchRevision view={view} run={run} edit={{...edit,text:'精简一下'}} text="精简一下"
            close={()=>revise(undefined)} back={()=>{}}/>}
        </>;
      }
      const root = createRoot(document.querySelector('main'));
      window.draw = page => root.render(<Fixture key={page} page={page}/>);
      window.draw('ask');
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 684, height: 820 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.route('https://fixture.invalid/friend.svg', route => route.fulfill({path:'build/icon.svg',contentType:'image/svg+xml'}));
  await page.setContent('<base href="https://fixture.invalid/"><div class="pi-app pi-assistant-page" style="display:block;min-width:0;overflow:auto"><main class="pi-message-column"></main></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const draw = (name: string) => page.evaluate(name => Reflect.get(window, 'draw')(name), name);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const events = () => page.evaluate(() => Reflect.get(window, 'calls').splice(0));
  const shot = async (name: string) => {
    const surface = page.locator('main');
    assert.ok(await surface.evaluate(el => el.scrollWidth <= el.clientWidth + 1), name);
    if (!evidence) return;
    mkdirSync(evidence, { recursive: true });
    await surface.screenshot({ path: join(evidence, name + '.png') });
  };
  async function checkScope(name: string) {
    const scope = page.getByRole('region', { name, exact: true });
    const measure = () => scope.evaluate(el => {
      const style = getComputedStyle(el);
      return {
        fits: [el, ...el.querySelectorAll('button')].every(node => node.scrollWidth <= node.clientWidth + 1),
        radius: parseFloat(style.borderRadius), background: style.backgroundColor,
      };
    });
    await page.emulateMedia({ colorScheme: 'light' });
    const wide = await measure();
    await page.setViewportSize({ width: 345, height: 790 });
    await page.emulateMedia({ colorScheme: 'dark' });
    const narrow = await measure();
    assert.notEqual(wide.background, narrow.background);
    for (const panel of [wide, narrow]) {
      assert.ok(panel.fits, name);
      assert.ok(panel.radius >= 12 && panel.radius <= 14);
    }
    await page.setViewportSize({ width: 684, height: 820 });
    await page.emulateMedia({ colorScheme: null });
  }
  await button('修改范围').waitFor();
  await checkScope('核对跟进范围');
  await shot('scope');
  await button('仅查这次').click();
  assert.deepEqual(await events(), [{once:[{kind:'calendar',object:'活动日历'}]}]);
  await button('修改范围').click();
  await page.getByLabel(/关键词/).fill('会议');
  await button('核对范围').click();
  assert.deepEqual(await events(), []);
  await button('允许持续跟进').click();
  const [approved] = await events();
  assert.equal(approved.op, 'watchCreate');
  assert.deepEqual(approved.targets, [{kind:'calendar',object:'活动日历',filter:'会议'}]);
  await draw('seats');
  await button('看候补名单').waitFor();
  assert.equal(await page.locator('.watch-units svg').count(), 32);
  assert.equal(await page.locator('.watch-units [data-excess]').count(), 8);
  assert.doesNotMatch(await page.locator('main').innerText(), /重复显示|完整的最后一条|采用这份/);
  await shot('change');
  await page.setViewportSize({width: 345, height: 790});
  await shot('change-narrow');
  await page.setViewportSize({width: 684, height: 820});
  await page.getByText('报名表', {exact:true}).click();
  await page.getByText('参与 32 人').waitFor();
  await button('看候补名单').click();
  await button('完整预览').click();
  await page.getByText(/完整的最后一条/).waitFor();
  await shot('full');
  await button('收起完整预览').click();
  await button('忽略').click();
  await button('撤回').click();
  assert.deepEqual(await events(), []);
  await button('看候补名单').click();
  const ignoredAt = Date.now();
  await button('忽略').click();
  await button('撤回').waitFor();
  await button('撤回').waitFor({state:'hidden', timeout: 10_000});
  assert.ok(Date.now() - ignoredAt >= 5950);
  assert.deepEqual(await events(), [{op:'ignore',id:'other',version:1}]);
  assert.equal(await button('看候补名单').count(), 0);
  await button('看询问草稿').click();
  await button('改一下').click();
  assert.deepEqual(await events(), []);
  await button('确认修改').click();
  await button('核对新版').click();
  await page.getByText('已改为短版').waitFor();
  assert.deepEqual(await events(), [{ op:'revise',id:'draft',version:1,text:'精简一下' }]);
  await button('采用这份').click();
  await button('查看原事项').waitFor();
  await shot('adopted');
  assert.deepEqual(await events(), [{ op:'adopt',id:'draft',version:2 }]);
  assert.equal(await button('忽略').count(), 0);
  await button('暂时不用').click();
  assert.deepEqual(await events(), [{op:'watchUpdate',id:'follow',version:4,action:'dismiss'}]);
  await draw('reply');
  await page.getByText('查看原文').click();
  await page.getByText(/完整回信/).waitFor();
  await page.getByText('收起原文').waitFor();
  await button('看回复草稿').click();
  await shot('reply');
  assert.deepEqual(await events(), []);
  await button('我已处理').click();
  await button('停止跟进').click();
  assert.deepEqual((await events()).map((e:{action:string})=>e.action), ['handled','stop']);
  await draw('active');
  await button('暂停这件事').click();
  await draw('paused');
  await button('核对后恢复').waitFor();
  await shot('paused');
  await button('核对后恢复').click();
  await button('结束跟进').click();
  assert.deepEqual((await events()).map((e:{action:string})=>e.action), ['pause','resume','stop']);
  await draw('once');
  await button('查看一次授权详情').click();
  assert.deepEqual(await events(), []);
  const card = await page.locator('main').innerText();
  assert.match(card, /待你授权.*核对一次.*截止.*只读所列文件.*不外发.*执行前可撤销/s);
  assert.doesNotMatch(card, /本条消息选择|本期 |核对一次授权|读取基准/);
  await checkScope('跟进范围');
  await shot('one-off');
  await button('授权跟进一次').click();
  await button('撤销跟进').click();
  await page.getByText('已撤销').waitFor();
  assert.deepEqual(await events(), [
    {op:'confirm',ownerId:'self',id:'one',token:'token'}, {op:'revoke',ownerId:'self',id:'one',token:'next'},
  ]);
  assert.deepEqual(errors, []);
});
