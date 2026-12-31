import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// The real sidebar and CSS, no desktop bridge. Snapshot changes below represent
// fresh results from the host, never a decision dispatched by the filter.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('审核 filters in place and restores Work filters, selection, order, scroll and draft focus', async t => {
  const fixture = await build({
    write: false, bundle: true, outdir: 'output', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import './app.css';
      import { WorkspaceSidebar } from './WorkspaceSidebar';
      import './navigation.css';
      import { sidebarKey } from './sidebar-view';
      localStorage.setItem(sidebarKey, JSON.stringify({status:'finished',sort:'manual',order:['/乙','/甲']}));
      localStorage.setItem('friend:sidebar-width-v1','218');
      const row=(id,patch={}) => ({ id,title:id,workspace:'/甲',kind:'chat',status:'idle',
        updated:1,archived:false,pinned:false,permission:'ask',...patch });
      const live = { status:'waiting',workReview:true };
      const plan = row('计划',live);
      const base = [
        row('当前',{lastReplyId:'seen'}),
        row('未读',{lastReplyId:'new',workspace:'/乙'}),
        ...Array.from({length:14},(_,i)=>row('完成'+i,{lastReplyId:String(i),workspace:'/其他'})),
        row('运行',{status:'running'}),row('失败',{status:'failed'}),row('中断',{status:'interrupted'}),
        row('归档',{...live,archived:true}), row('代答',{status:'waiting',workActivity:'待回复问题'}),
        row('自动恢复',{quota:{state:'waiting',token:'a'}}), row('无凭据',{quota:{state:'confirm'}}),
      ];
      const calls = [];
      const log = value => { calls.push(value); document.body.dataset.calls=JSON.stringify(calls) };
      function App() {
        const [step,update]=useState(0);
        window.advance=update;
        const sessions=[...base, ...(step<1 ? [plan,row('置顶审批',{...live,pinned:true,workspace:'/丙'}),
          row('待答',{...live,workspace:'/乙'}),row('续跑',{quota:{state:'confirm',token:'b'}})] : [])];
        if (step===3) sessions.push(...Array.from({length:107},(_,i)=>row('新请求'+i,live)));
        const assistantWork={enabled:true,ownerId:'owner',recents:[],open:log,
          index:{ownerId:'owner',projectId:'p',items:[{id:'m',title:'出行',executions:[
            {taskId:'t',sessionId:'s',title:'确认时间',awaitingReply:step<2},
            {taskId:'n',sessionId:'other',title:'只读'},
            {taskId:'new',sessionId:'新请求0',title:'重复的关联标记',awaitingReply:step===3}]}]}};
        return <div className="pi-app" data-workspace-mode="work">
          <WorkspaceSidebar snapshot={{sessions,tasks:[],workProjects:[{path:'/空组',name:'空组'}],settings:{profiles:[]}}}
            mode="work" modeSwitch={<span>Work</span>} assistantWork={assistantWork}
            selectedId="当前" seen={{当前:'seen'}} act={log} select={log} onMarkRead={log}/>
          <textarea aria-label="草稿" defaultValue="保留这份草稿"/>
        </div>
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 900, height: 610 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://fixture.test/');
  for (const asset of fixture.outputFiles) {
    if (asset.path.endsWith('.css')) await page.addStyleTag({ content: asset.text });
    else await page.addScriptTag({ content: asset.text });
  }
  const toggle = page.getByRole('button', { name: '审核', exact: true });
  await toggle.waitFor();
  const badge = toggle.locator('.work-review-count');
  assert.equal(await badge.innerText(), '5');
  assert.equal(await toggle.getAttribute('aria-description'), '5 个会话待审核');
  const tools = await page.locator('.work-navigation-tools button').evaluateAll(nodes =>
    nodes.map(node => {const b = node.getBoundingClientRect(); return [b.y, b.width, b.right]}));
  assert.equal(tools.length, 5);
  assert.ok(tools.every(([y, width, right]) => y === tools[0][0] && width >= 30 && right <= 218));
  const draft = page.getByRole('textbox');
  const list = page.locator('.pi-sidebar-main');
  const ids = () => list.locator('.pi-session-row').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-session-id')));
  const saved = await ids();
  assert.deepEqual(saved.slice(0, 2), ['未读', '当前']);
  await list.evaluate(el => { el.scrollTop = 90; el.dispatchEvent(new Event('scroll')); });
  await draft.focus();
  await draft.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(1, 4));
  const calls = () => page.locator('body').getAttribute('data-calls');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await badge.innerText(), '5');
  assert.equal(await calls(), null);
  assert.deepEqual(await ids(), ['置顶审批', '待答', '计划', '续跑']);
  assert.equal(await list.locator('.pi-project').count(), 2);
  assert.equal(await list.locator('.pi-assistant-work-nav button').count(), 1);
  assert.doesNotMatch(await list.innerText(), /只读|其他|空组|代答|自动恢复/);
  assert.equal(await list.evaluate(el => el.scrollTop), 0);
  await toggle.click();
  assert.deepEqual(await ids(), saved);
  assert.equal(await list.evaluate(el => el.scrollTop), 90);
  assert.equal(await badge.innerText(), '5');
  assert.deepEqual(await draft.evaluate(el => {
    const box = el as HTMLTextAreaElement;
    return [box === document.activeElement, box.value, box.selectionStart, box.selectionEnd];
  }), [true, '保留这份草稿', 1, 4]);
  assert.equal(await calls(), null);
  await toggle.press('Space');
  await list.getByRole('button', { name: '计划', exact: true }).click();
  assert.equal(await calls(), '["计划"]');
  await page.evaluate(() => Reflect.get(window, 'advance')(1));
  await list.locator('.pi-session-row').first().waitFor({ state:'detached' });
  assert.equal(await badge.innerText(), '1');
  assert.equal(await list.locator('.pi-pinned-heading,.pi-project,.pi-project-empty').count(), 0);
  await list.getByRole('button',{name:'出行 · 确认时间'}).click();
  assert.deepEqual(JSON.parse((await calls())!), ['计划',{itemId:'m',taskId:'t',sessionId:'s'}]);
  await page.evaluate(() => Reflect.get(window, 'advance')(2));
  await list.getByText('暂无待审核会话').waitFor();
  assert.equal(await list.innerText(), '暂无待审核会话');
  assert.equal(await badge.count(), 0);
  assert.equal(await toggle.getAttribute('aria-description'), null);
  await toggle.press('Enter');
  assert.deepEqual(await ids(), saved);
  await page.getByRole('button', {name:'查看归档'}).click();
  assert.deepEqual(await ids(), ['归档']);
  await toggle.click();
  assert.equal(await list.innerText(), '暂无待审核会话');
  await toggle.click();
  assert.deepEqual(await ids(), ['归档']);
  await page.evaluate(() => Reflect.get(window, 'advance')(3));
  await badge.waitFor();
  assert.equal(await badge.innerText(), '107');
  const bounds = await badge.evaluate(el => {
    const box = el.getBoundingClientRect();
    const button = el.parentElement!.getBoundingClientRect();
    const sidebar = el.closest('aside')!.getBoundingClientRect();
    return {fits:box.right <= sidebar.right && box.left >= button.left && box.top < button.top + 3 &&
      box.bottom < button.top + button.height / 2 && el.scrollWidth <= el.clientWidth};
  });
  assert.ok(bounds.fits, 'the multi-digit badge stays in the upper right of the narrow rail');
  await toggle.click();
  assert.equal((await ids()).length, 107);
  assert.equal(await list.locator('[data-assistant-review]').count(), 0);
  assert.equal(await badge.innerText(), '107');
  await page.evaluate(() => Reflect.get(window, 'advance')(4));
  await badge.waitFor({state:'detached'});
  assert.equal(await list.innerText(), '暂无待审核会话');
  assert.deepEqual(errors, []);
});
