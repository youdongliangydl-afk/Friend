import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { WorkGitCommit, WorkGitStatus } from '../src/pi/work-git-contract';

const browserPath = process.env.FRIEND_PI_GIT_BROWSER_PATH;
const screenshots = process.env.FRIEND_PI_GIT_SCREENSHOTS;
type Fixture = { status: WorkGitStatus; commits: WorkGitCommit[]; patch: string };
type Harness = { fixture: Fixture; showRepository: (sessionId: string) => void };

test('V2 Git list scrolls to older commits and restores the view at 280px', {
  skip: !browserPath && 'Set FRIEND_PI_GIT_BROWSER_PATH to a local Chromium executable',
}, async t => {
  const browser = await chromium.launch({ executablePath: browserPath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 280, height: 720 } });
  const failures: string[] = [];
  page.on('pageerror', error => failures.push(error.message));
  await page.setContent(`<style>
    body { margin: 0; }
    .pwb-body { height: 700px; overflow: auto; padding: 10px; }
  </style><main id="app" class="pwb-body"></main>`);
  async function capture(name: string) {
    if (screenshots) await page.screenshot({ path: join(screenshots, name + '.png'), animations: 'disabled' });
  }
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'jsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './src/pi/renderer/app.css';
        import { WorkRepository } from './src/pi/renderer/WorkRepository';
        const root = createRoot(document.querySelector('#app'));
        globalThis.showRepository = id => root.render(<WorkRepository key={id} sessionId={id} workspace="/test"/>);
        globalThis.friendPi = { workGit: async (id, request) => {
          const f = globalThis.fixture;
          const status = id === 'a' ? f.status : {...f.status, changes: []};
          const common = { ok: true, op: request.op, root: status.root, worktreeIdentity: status.worktreeIdentity };
          switch (request.op) {
            case 'status': return { ...common, status };
            case 'branches': return { ...common, branches: [], remotes: [] };
            case 'diff': return { ...common, diff: { status, staged: f.patch, unstaged: f.patch, untracked: [], branch: null } };
            case 'history': {
              const start = Number(request.cursor ?? 0);
              const end = start + request.limit;
              // Resolve asynchronously so the renderer must advance each cursor in order.
              await new Promise(resolve => setTimeout(resolve, 15));
              return { ...common, commits: f.commits.slice(start, end),
                nextCursor: end < f.commits.length ? String(end) : null };
            }
            case 'commit-diff': {
              const commit = f.commits.find(c => c.hash === request.hash);
              return commit ? { ...common, commit, files: ['说明.md', '第二份.md'], patch: f.patch }
                : { ok: false, code: 'invalid-request', message: '提交不可达' };
            }
            default: throw Error('Unexpected Git write: ' + request.op);
          }
        } };
      `,
    },
    bundle: true,
    write: false,
    outdir: 'test-output',
    jsx: 'automatic',
  });
  for (const output of bundle.outputFiles) {
    if (output.path.endsWith('.css')) await page.addStyleTag({ content: output.text });
    else if (output.path.endsWith('.js')) await page.addScriptTag({ content: output.text });
  }
  const change = { kind: 'tracked', path: '说明.md', index: 'M', worktree: 'M' } as const;
  const status: WorkGitStatus = {
    root: '/test', branch: 'main', head: 'a'.repeat(40), upstream: null,
    ahead: null, behind: null, changes: [change, { kind: 'untracked', path: '新文档.md', index: '?', worktree: '?' }],
    version: 'old', stagedVersion: 'old-index', worktreeIdentity: 'worktree',
  };
  const subjects = ['整理活动报名须知', '调整志愿者到场时间', '更新现场联络人', '调整读书会报名人数',
    '补充交通指引', '确认活动场地', '创建读书会项目'];
  const commits: WorkGitCommit[] = Array.from({ length: 132 }, (_, i) => ({
    hash: i.toString(16).padStart(7, '0').padEnd(40, '0'), parents: [],
    subject: subjects[i] ?? (i === 131 ? '最早的提交' : '提交 ' + (i + 1)),
    author: '周宁', date: '2026-12-31T00:00:00Z', refs: [],
  }));
  const patch = ['@@ -1,70 +1,70 @@', ...Array.from({ length: 70 }, (_, i) =>
    i === 3 ? '-原到场时间：09:00\n+新到场时间：09:30' : ' 第 ' + (i + 1) + ' 行')].join('\n');
  async function show(id: string) {
    await page.evaluate(session => (globalThis as unknown as Harness).showRepository(session), id);
  }
  async function fixture(value: Fixture) {
    await page.evaluate(next => { (globalThis as unknown as Harness).fixture = next; }, value);
  }
  async function switchAway() {
    await show('b');
    await page.getByText('没有未提交改动').waitFor();
  }
  await fixture({ status, commits, patch });
  await show('a');
  await page.getByRole('region', { name: '未暂存' }).getByRole('button', { name: '新文档.md 未跟踪', exact: true }).waitFor();
  await page.getByRole('region', { name: '已暂存' }).getByRole('button', { name: '说明.md', exact: true }).waitFor();
  await capture('uncommitted');
  await page.getByRole('region', { name: '未暂存' }).getByRole('button', { name: '说明.md', exact: true }).click();
  const code = page.locator('.pwr-code');
  await code.waitFor();
  await code.evaluate(async element => {
    element.scrollTop = 41 * element.children[0].getBoundingClientRect().height;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const top = await code.evaluate(el => el.scrollTop);
  assert(top > 500);
  await switchAway();
  await show('a');
  await code.waitFor();
  assert(Math.abs(await code.evaluate(el => el.scrollTop) - top) < 29);
  await switchAway();
  await fixture({ status: { ...status, version: 'stage-only', changes: [{ ...change, worktree: '.' }] }, commits, patch });
  await show('a');
  await page.getByText('「说明.md」已不在未暂存列表').waitFor();
  assert.equal(await page.getByRole('region', { name: '文件差异' }).count(), 0);
  await page.getByRole('button', { name: '提交历史', exact: true }).click();
  const log = page.getByRole('region', { name: '提交记录', exact: true });
  const rows = log.locator('.pwr-commit');
  const detail = page.getByRole('region', { name: '提交详情' });
  const back = page.getByRole('button', { name: '返回提交历史', exact: true });
  const earliest = log.getByRole('button', { name: /最早的提交/ });
  await log.getByRole('button', { name: /创建读书会项目/ }).waitFor();
  assert.equal(await rows.count(), 60);
  assert.equal(await log.getByRole('button', { pressed: true }).count(), 0);
  assert.equal(await detail.count(), 0);
  assert.equal(await page.getByRole('button', { name: '加载更早的提交' }).count(), 0);
  await capture('history');

  // Exercise successive pages through the real scroll surface.
  for (const expected of [120, 132]) {
    await log.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(count => document.querySelectorAll('.pwr-history-log .pwr-commit').length === count, expected);
  }
  assert.equal(await rows.evaluateAll(items => new Set(items.map(item => item.getAttribute('data-commit'))).size), commits.length);
  await log.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const listTop = await log.evaluate(el => el.scrollTop);
  await earliest.click();
  await page.getByRole('heading', { name: '最早的提交' }).waitFor();
  assert.equal(await log.count(), 0);
  assert.equal(await rows.count(), 0);
  assert.equal(await back.evaluate(element => document.activeElement === element), true);
  const commitFile = page.getByRole('combobox', { name: '查看提交文件' });
  await commitFile.selectOption('第二份.md');
  await code.waitFor();
  await capture('selected-commit');
  await back.click();
  assert.equal(await detail.count(), 0);
  assert.equal(await log.evaluate(el => el.scrollTop), listTop);
  assert.equal(await earliest.evaluate(el => document.activeElement === el), true);

  await earliest.click();
  await commitFile.selectOption('第二份.md');
  await code.waitFor();
  await switchAway();
  await show('a');
  await page.getByRole('heading', { name: '最早的提交' }).waitFor();
  assert.equal(await commitFile.inputValue(), '第二份.md');
  await back.press('Escape');
  await earliest.waitFor();
  assert.equal(await log.evaluate(el => el.scrollTop), listTop);
  assert.equal(await detail.count(), 0);
  await earliest.click();
  await code.waitFor();
  await switchAway();
  await fixture({ status, commits: commits.slice(0, 1), patch });
  await show('a');
  await page.getByText('原提交无法恢复').waitFor();
  assert.equal(await page.getByRole('region', { name: '提交差异' }).count(), 0);
  await page.getByRole('button', { name: '未提交', exact: true }).click();
  await page.getByRole('button', { name: '提交', exact: true }).click();
  await page.getByRole('textbox', { name: '提交说明' }).fill('调整到场时间');
  await switchAway();
  await show('a');
  assert.equal(await page.getByRole('textbox', { name: '提交说明' }).inputValue(), '调整到场时间');
  await switchAway();
  await fixture({
    status: { ...status, version: 'new', stagedVersion: 'new-index', changes: [change, { ...change, path: '通知模板.md', worktree: '.' }] },
    commits,
    patch,
  });
  await show('a');
  await page.getByRole('button', { name: '核对新差异', exact: true }).click();
  await page.getByRole('button', { name: '确认暂存范围', exact: true }).click();
  await page.getByRole('button', { name: '仅提交已暂存的 2 个文件' }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: '提交说明' }).inputValue(), '调整到场时间');
  assert.equal(await page.locator('.pwb-body').evaluate(body => body.scrollWidth <= body.clientWidth), true);
  assert.deepEqual(failures, []);
});
