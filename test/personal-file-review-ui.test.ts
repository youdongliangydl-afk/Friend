import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;

test('Personal file cards fit narrow widths, preview the selected version and wait for explicit confirmation', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the offline renderer',
}, async t => {
  const bundle = await build({
    write: false, outdir: 'output', bundle: true, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PersonalFileApproval } from './PersonalFileApproval';
      import { DecisionCards } from './PersonalDecisionList';
      import './app.css';
      import './app-chat.css';
      import './personal-task-board.css';
      import './personal-rail.css';
      import './personal-air.css';
      const root = createRoot(document.getElementById('root'));
      const pending = { id:'p', kind:'approval', risk:'write', target:'/活动资料/报名名单.csv',
        before:'活动,人数\\n读书会,24', after:'活动,人数\\n读书会,32',
        personalFile:{ modified:1800000000000, destination:'/活动资料/报名名单 - 副本 2.csv' } };
      const trash = { id:'t', kind:'trash', state:'pending', allowReject:true, token:'old',
        choices:[{id:'a', label:'/活动资料/报名名单 - 副本.csv', detail:'2026/12/31 14:30:00 · 旧副本 · 31 字节'},
          {id:'b', label:'/'+'a'.repeat(70)+'/清单.csv', detail:'旧副本 · 18 字节'}],
        trashPreviews:{a:'第一版', b:'第二版'} };
      const remove = { id:'r', kind:'approval', risk:'delete', target:'/活动资料/旧版导出',
        title:'永久删除 36 份文件', detail:'无法恢复' };
      window.calls = [];
      const act = async action => { window.calls.push(action); return {status:'resolved'} };
      window.draw = id => root.render(id === 'trash'
        ? <div className="pa-decision-list"><DecisionCards decisions={[trash]} submit={(_, response) => act(response)}/></div>
        : <PersonalFileApproval key={id} pending={id === 'remove' ? remove : id === 'incomplete'
          ? { ...remove, detail:'' } : pending} act={act} sessionId="s" replaced={false}/>);
      window.draw('copy');
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(2500);
  await page.setContent('<!doctype html><div class="pi-app pi-assistant-page" data-mode="light" style="display:block"><div id="root" style="width:590px"></div></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const button = (name: string) => page.getByRole('button', {name, exact:true});
  const card = page.locator('.pa-file-review');
  const capture = async (name: string) => {
    const path = process.env.FRIEND_036_FILE_CAPTURE;
    if (path) await card.screenshot({ path: path + '/' + name + '.png' });
  };
  const calls = () => page.evaluate(() => Reflect.get(window, 'calls'));
  const draw = (mode: string) => page.evaluate(mode => Reflect.get(window, 'draw')(mode), mode);
  const fits = async () => assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && getComputedStyle(el).borderRadius === '14px'));
  await fits();
  await capture('01-file-target');
  await page.locator('summary').click();
  assert.equal(await page.getByLabel('当前文件全文').innerText(), '活动,人数\n读书会,24');
  assert.match(await card.innerText(), /覆盖原文件可能无法撤销.*报名名单 - 副本 2.csv/s);
  assert.deepEqual(await calls(), []);
  await button('覆盖原文件').click();
  assert.deepEqual(await calls(), [{type:'answer', id:'s', requestId:'p', value:true}]);
  await draw('again');
  await page.locator('#root').evaluate(el => { el.style.width = '276px'; });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForFunction(() => {
    const node = document.querySelector('.pa-file-review');
    const action = node?.querySelector<HTMLButtonElement>('button.pi-primary');
    return node && action && !action.disabled && getComputedStyle(node).colorScheme === 'dark';
  });
  await fits();
  await capture('02-narrow-dark');
  await button('另存副本').click();
  assert.deepEqual((await calls())[1], {type:'savePersonalCopy', id:'s', requestId:'p'});
  await draw('trash');
  assert.ok(await button('移到废纸篓').isDisabled());
  await page.getByRole('radio', { name:'/活动资料/报名名单 - 副本.csv', exact:true }).check();
  await page.locator('summary').click();
  assert.equal(await page.getByLabel('旧副本预览').innerText(), '第一版');
  await page.getByRole('radio').last().check();
  assert.ok(await page.getByLabel('旧副本预览').isHidden());
  await page.locator('summary').click();
  assert.equal(await page.getByLabel('旧副本预览').innerText(), '第二版');
  await fits();
  await capture('03-trash-selection');
  assert.equal((await calls()).length, 2);
  await button('移到废纸篓').click();
  assert.deepEqual((await calls())[2], {kind:'choice', choiceId:'b'});
  await draw('remove');
  await button('确认删除').waitFor();
  assert.match(await card.innerText(), /旧版导出.*永久删除 36 份文件.*无法恢复/s);
  assert.equal((await calls()).length, 3);
  await capture('04-critical');
  await button('确认删除').click();
  assert.deepEqual((await calls())[3], {type:'answer', id:'s', requestId:'r', value:true});
  await draw('incomplete');
  await page.getByText('文件改动待核实').waitFor();
  assert.equal(await button('确认删除').count(), 0);
  await capture('05-incomplete-effect');
  await button('取消').click();
  assert.deepEqual((await calls())[4], {type:'answer', id:'s', requestId:'r', value:false});
});
