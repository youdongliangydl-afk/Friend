import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { BotAction } from '../src/pi/bots-contract';

const executablePath = process.env.FRIEND_STYLE_BROWSER;

test('Bots memory keeps scope, owner, draft and version boundaries in the renderer', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer',
  timeout: 45_000,
}, async t => {
  const bundle = await build({
    bundle: true, write: false, outdir: 'out', format: 'iife', platform: 'browser', jsx: 'automatic',
    plugins: [{
      name: 'memory-test-ids',
      setup(plugin) {
        plugin.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto', namespace: 'memory-test' }));
        plugin.onLoad({ filter: /.*/, namespace: 'memory-test' }, () => ({
          contents: "let next=0; export const randomUUID=()=> 'created-'+ ++next;",
        }));
      },
    }],
    stdin: { resolveDir: join(process.cwd(), 'src/pi/renderer'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { BotsMemory } from './BotsMemory';
      import { applyBotMemory, newBotMemories, purgeBotMemories } from '../bots-memory';
      import './app.css';
      const calls = window.calls = [];
      const backs = window.backs = [];
      const state = {
        bots: [{id:'he',name:'小禾',duty:'页面设计',color:'#7653ba'},{id:'heng',name:'阿衡',duty:'费用核算',color:'#178466'}],
        groups: [
          {id:'club',name:'春日读书会',files:[
            {id:'page-1',groupId:'club',botId:'he',name:'报名页.html',version:1,at:1},
            {id:'page-2',groupId:'club',botId:'he',name:'报名页.html',version:2,at:2},
          ], messages:[{id:'first',text:'按 24 人准备'}]},
          {id:'shop',name:'书店日常',files:[],messages:[]},
        ],
        memories:newBotMemories(),revision:1,
      };
      state.memories.items = [
        {id:'u',scope:'user',owner:'self',title:'费用展示',value:'只写总额',version:1},
        {id:'b',scope:'bot',owner:'he',title:'表单设计',value:'先写费用',version:1},
        {id:'c',scope:'group',owner:'club',title:'活动地点',value:'青桐书店',version:1},
      ];
      const root = createRoot(document.querySelector('main'));
      let initialScope = 'user';
      let initialOwner;
      let staleValue;
      let bridgeAct = request => act(request);
      window.friendPi = {};
      const render = () => root.render(<BotsMemory
        key={initialScope + ':' + initialOwner} state={structuredClone(state)} act={bridgeAct}
        initialScope={initialScope} initialOwner={initialOwner}
        onFile={(...args) => backs.push(['file', ...args])}
        onGroup={id => backs.push(['group', id])}
        onBack={() => root.render(<span>已返回</span>)}
      />);
      const act = async action => {
        calls.push(action);
        purgeBotMemories(state);
        if (action.type === 'editMemory' && staleValue) {
          applyBotMemory(state,{...action,value:staleValue});
          staleValue = undefined;
          state.revision++;
        }
        if (action.type !== 'snapshot') {
          applyBotMemory(state, action);
          state.revision++;
        }
        render();
        return {state:structuredClone(state)};
      };
      window.stale = value => { staleValue = value };
      window.mount = (scope, owner) => {
        initialScope = scope;
        initialOwner = owner;
        bridgeAct = request => act(request);
        render();
      };
      window.expire = () => {
        const group = state.memories.items.find(item => item.id === 'c');
        group.undoUntil = Date.now() + 1000;
        render();
      };
      render();
    ` },
  });
  const browser = await chromium.launch({ executablePath, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 940, height: 700 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4_000);
  await page.setContent('<html lang="zh-CN"><body><main style="display:flex;height:100%"></main></body></html>');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith('.js')) await page.addScriptTag({ content: file.text });
  }
  const memory = page.getByRole('region', { name: '记忆', exact: true });
  const button = (name: string) => memory.getByRole('button', { name, exact: true });
  const record = (title: string) => memory.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const content = memory.getByLabel('改为', { exact: true });
  const auth = memory.getByRole('switch', { name: 'Work', exact: true });

  await memory.getByText('只写总额', { exact: true }).waitFor();
  assert.equal(await auth.getAttribute('aria-checked'), 'false');
  await auth.click();
  assert.equal(await auth.getAttribute('aria-checked'), 'true');
  assert.equal(await memory.getByRole('switch', { name: 'Personal' }).getAttribute('aria-checked'), 'false');
  assert.equal(await memory.getByRole('switch', { name: 'Bots' }).getAttribute('aria-checked'), 'false');

  await button('修改 费用展示').click();
  await content.fill('先写每人费用');
  await button('Bot 记忆').click();
  assert.equal(await memory.getByRole('switch').count(), 0);
  await button('修改 表单设计').click();
  await content.fill('标明人数上限');
  await memory.getByLabel('切换 Bot').selectOption('heng');
  await memory.getByText('暂无记忆').waitFor();
  await button('新增记忆').click();
  await memory.getByLabel('标题', { exact: true }).fill('核算口径');
  await memory.getByLabel('内容', { exact: true }).fill('按实际到场人数');
  await button('保存').click();
  await record('核算口径').waitFor();
  await memory.getByLabel('切换 Bot').selectOption('he');
  assert.equal(await content.inputValue(), '标明人数上限');
  await content.press('Escape');
  await memory.getByText('先写费用', { exact: true }).waitFor();
  assert.equal(await record('核算口径').count(), 0);
  await button('用户记忆').click();
  assert.equal(await content.inputValue(), '先写每人费用');
  await button('返回').click();
  await page.getByText('已返回', { exact: true }).waitFor();
  await page.evaluate("window.mount('user')");
  assert.equal(await content.inputValue(), '先写每人费用');

  await page.evaluate("window.stale('展示人数和总额')");
  await button('保存').click();
  await button('以最新版本为原值').waitFor();
  assert.equal(await content.inputValue(), '先写每人费用');
  assert.equal(await button('保存').isDisabled(), true);
  await button('以最新版本为原值').click();
  await button('保存').click();
  const preference = record('费用展示');
  assert.match(await preference.innerText(), /原来\s+展示人数和总额\s+现在\s+先写每人费用/);
  await button('撤销修改 费用展示').click();
  await preference.getByText('展示人数和总额', { exact: true }).waitFor();
  assert.equal(await preference.getByText('先写每人费用', { exact: true }).count(), 0);

  await button('讨论组记忆').click();
  assert.equal(await memory.getByLabel('切换讨论组').inputValue(), 'club');
  assert.equal(await button('打开 报名页.html 第 1 版').count(), 0);
  await button('打开 报名页.html 第 2 版').click();
  await button('回到对话').click();
  await button('删除 活动地点').click();
  await button('撤销删除 活动地点').waitFor();
  assert.equal(await record('活动地点').count(), 0);
  await memory.getByLabel('切换讨论组').selectOption('shop');
  await memory.getByText('暂无群文件').waitFor();
  assert.equal(await button('撤销删除 活动地点').count(), 0);
  await memory.getByLabel('切换讨论组').selectOption('club');
  await button('撤销删除 活动地点').click();
  await record('活动地点').waitFor();
  assert.deepEqual(await page.evaluate('window.backs'), [['file','club','page-2'],['group','club']]);

  await page.clock.install();
  await button('删除 活动地点').click();
  await button('撤销删除 活动地点').waitFor();
  await page.evaluate('window.expire()');
  await page.clock.runFor(1100);
  await button('撤销删除 活动地点').waitFor({ state: 'detached' });
  assert.equal(await record('活动地点').count(), 0);
  assert.equal(await button('打开 报名页.html 第 2 版').count(), 1);
  assert.deepEqual(await page.evaluate('window.calls') as BotAction[], [
    {type:'grantMemory',entry:'work',allowed:true},
    {type:'remember',scope:'bot',owner:'heng',title:'核算口径',value:'按实际到场人数'},
    {type:'editMemory',id:'u',version:1,value:'先写每人费用'},
    {type:'snapshot'},
    {type:'editMemory',id:'u',version:2,value:'先写每人费用'},
    {type:'undoMemory',id:'u',version:3},
    {type:'deleteMemory',id:'c',version:1},
    {type:'undoMemory',id:'c',version:2},
    {type:'deleteMemory',id:'c',version:3},
  ]);
  assert.deepEqual(errors, []);
});
