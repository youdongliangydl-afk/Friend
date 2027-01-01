import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('Work project search opens the last visit and offers live alternatives when it is unavailable', {
  skip: !executablePath,
}, async t => {
  const bundle = await build({
    write: false, bundle: true, outdir: 'output', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'settings-fixture',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/SettingsPanel$/ }, () => ({ path: 'settings', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export const sections=[], searchableFields=[], shortcutFields=()=>[];',
        }));
      },
    }],
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import './app.css';
      import { GlobalSearch } from './GlobalSearch';
      import { WorkVisits } from './work-search';
      const project = '/Projects/活动网站';
      const mobile = { id: 'mobile', title: '手机报名页', workspace: project, kind: 'chat', updated: 1, archived: false };
      const exportData = { ...mobile, id: 'export', title: '数据导出', updated: 100 };
      const api = { ...mobile, id: 'api', title: '报名接口', updated: 10 };
      const other = { ...mobile, id: 'other', title: '另一个项目的会话', workspace: '/Projects/后台' };
      const temp = { ...mobile, id: 'temp', title: '临时笔记', temporary: true, updated: 200 };
      const visits = new WorkVisits();
      visits.rememberProject(mobile);
      window.friendPi = {
        searchMessages: async () => ({hits: [], skipped: 0}),
        list: async () => [],
      };
      function App() {
        const [opened, setOpened] = useState(true);
        const [current, select] = useState(other);
        const [sessions, replace] = useState([mobile, exportData, api, other, temp]);
        window.archivePrevious = () => replace([ { ...mobile, archived: true }, exportData, api, other, temp ]);
        window.removeAlternatives = () => replace([ { ...mobile, archived: true }, other, temp ]);
        window.movePrevious = () => replace([ { ...mobile, archived: true }, exportData, { ...api, workspace: other.workspace }, other, temp ]);
        const snapshot = { sessions, settings: { profiles: [] }, tasks: [] };
        return <>
          <button onClick={() => setOpened(true)}>搜索</button>
          <output>{current.title}</output>
          {opened && <GlobalSearch mode="work" snapshot={snapshot} start="project" current={current} visits={visits}
            canBack={false} canForward={false} onClose={() => setOpened(false)}
            onPick={action => {
              if (action.type !== 'session') throw Error('Unexpected action');
              const session = sessions.find(session => session.id === action.id);
              if (!session) throw Error('Missing session');
              if (action.project && action.project !== session.workspace) throw Error('Incorrect landing scope');
              select(session);
              visits.rememberProject(session);
              setOpened(false);
            }}/>}
        </>;
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 760, height: 550 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.setContent('<div id="root"></div>');
  for (const asset of bundle.outputFiles) {
    if (asset.path.endsWith('.css')) await page.addStyleTag({ content: asset.text });
    else await page.addScriptTag({ content: asset.text });
  }
  const shot = async (name: string) => {
    if (process.env.FRIEND_STYLE_OUTPUT)
      await page.getByRole('dialog', { name: '全局搜索' }).screenshot({ path: process.env.FRIEND_STYLE_OUTPUT + '/' + name + '.png' });
  };
  const query = page.locator('.pg-query input');
  const dialog = page.getByRole('dialog', { name: '全局搜索' });
  const current = page.locator('output');
  const options = dialog.getByRole('option');
  const findProject = async () => {
    await query.fill('活动网站');
    await options.filter({ hasText: '/Projects/活动网站' }).waitFor();
  };
  const reopen = async () => {
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await findProject();
  };
  await findProject();
  assert.match(await options.first().innerText(), /继续 · 手机报名页/);
  await shot('W01-项目落点');
  await query.press('Enter');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await current.textContent(), '手机报名页');

  await page.evaluate('window.archivePrevious()');
  await page.setViewportSize({ width: 415, height: 535 });
  await reopen();
  await query.press('Enter');
  await dialog.getByRole('listbox', { name: '可用会话' }).waitFor();
  assert.equal(await query.inputValue(), '活动网站');
  assert.equal(await current.textContent(), '手机报名页');
  assert.deepEqual(await options.allTextContents(), ['数据导出', '报名接口']);
  await query.press('Enter');
  assert.equal(await dialog.count(), 1);
  await shot('W02-窄窗回退');
  await query.press('Escape');
  assert.equal(await query.inputValue(), '活动网站');
  await options.filter({ hasText: '/Projects/活动网站' }).click();
  await dialog.getByRole('button', { name: '取消' }).click();
  assert.equal(await query.inputValue(), '活动网站');
  await query.press('Enter');
  await query.press('ArrowDown');
  await query.press('ArrowDown');
  await query.press('Enter');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await current.textContent(), '报名接口');

  await reopen();
  await page.evaluate('window.movePrevious()');
  await dialog.getByText('继续 · 报名接口').waitFor({ state: 'detached' });
  await query.press('Enter');
  await dialog.getByRole('listbox', { name: '可用会话' }).waitFor();
  assert.deepEqual(await options.allTextContents(), ['数据导出']);
  await page.evaluate('window.removeAlternatives()');
  await dialog.getByText('暂无可用会话').waitFor();
  assert.equal(await options.count(), 0);
  assert.equal(await query.inputValue(), '活动网站');
  await dialog.getByRole('button', { name: '取消' }).click();
  await query.press('Escape');
  assert.deepEqual(errors, []);
});
