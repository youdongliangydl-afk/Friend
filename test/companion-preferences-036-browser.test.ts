import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_PREFERENCES_EVIDENCE;

test('Personal settings preserve source grants and show a concise, scoped data removal review', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 45_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { useState } from 'react';
      import { CompanionSettings } from './CompanionSettings';
      import './app.css';
      import './settings-panel.css';
      import './settings-compact.css';
      const source = { enabled: true, scope: 'https://example.invalid/agenda', updatedAt: 1 };
      const closed = { enabled: false, scope: '', updatedAt: 0 };
      const initial = {
        owner: 'synthetic-personal', revision: 1, profiles: [], preparations: [], alerts: [], goals: [],
        used: 3200000, reserved: 500000, resetAt: new Date(2031, 1, 1).getTime(),
        prefs: {
          monthlyLimit: 10000000, modelId: '', proactive: false, sensing: false, apps: [], modelGrants: {},
          grants: { lark: closed, browser: source, work: closed, files: closed, calendar: closed, mail: closed },
        },
      };
      window.calls = [];
      function Fixture({ section, readFails, records }) {
        const erasePage = section === '数据管理';
        const [view, setView] = useState({
          ...initial,
          prefs: { ...initial.prefs, exclude: records ? ['购物优惠'] : [] },
          ...(readFails && { sourceStatus: { browser: '页面读取失败' } }),
        });
        const run = async command => {
          window.calls.push(command);
          if (command.op === 'update') {
            const next = { ...view, prefs: { ...view.prefs, ...command.patch } };
            setView(next);
            return next;
          }
          if (command.op === 'source') {
            const next = {
              ...view, sourceStatus: undefined, prefs: {
                ...view.prefs, grants: { ...view.prefs.grants, browser: { ...source, ...command, updatedAt: 2 } },
              },
            };
            setView(next);
            return next;
          }
          if (command.op === 'data' && command.action === 'preview') return {
            ...view, dataPreview: {
              ticket: 'synthetic-review', action: 'delete',
              counts: { memories: records ? 2 : 0, conversation: 0, matters: 0 },
              profileCounts: { fields: records ? 1 : 0, rules: records ? 2 : 0 },
              details: ['删除个人记忆、版本及其本机索引。'],
            },
          };
          return view;
        };
        return <>
          {erasePage && <h1>清除个人数据</h1>}
          <CompanionSettings section={section} view={view} run={run} onChat={() => {}}
            embedded={erasePage} searchAnchor={erasePage ? '清除个人数据' : undefined} />
        </>;
      }
      const root = createRoot(document.querySelector('main'));
      window.draw = (section, readFails = false, records = false) => {
        window.calls = [];
        flushSync(() => root.render(<Fixture key={section + readFails + records}
          section={section} readFails={readFails} records={records} />));
      };
      window.draw('主动工作');
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 620, height: 720 }, locale: 'zh-CN' });
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html lang="zh-CN"><body><main class="pi-settings-panel"></main></body></html>');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith('.js')) await page.addScriptTag({ content: file.text });
  }
  await page.addStyleTag({ content: `
    :root { --pi-paper: #fff; --pi-line: #dedde2; --pi-ink: #22222a; --pi-secondary: #555560;
      --pi-surface: #f4f4f6; --pi-brand: #363641; --pi-action: #363641; --pi-onAction: #fff; }
    body { margin: 0; padding: 12px; background: var(--pi-paper); color: var(--pi-ink); font: 14px system-ui,sans-serif; }
    main.pi-settings-panel { position: static; width: 100%; height: auto; display: block; }
  ` });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const capture = async (name: string) => {
    if (!evidence) return;
    mkdirSync(evidence, { recursive: true });
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await page.screenshot({ path: join(evidence, name + '.png') });
  };

  const proactive = page.getByRole('switch', { name: '允许主动工作' });
  await proactive.waitFor();
  const model = page.getByRole('combobox', { name: '主动工作的模型' });
  assert.ok(await model.evaluate(el => el.clientWidth >= 110));
  await capture('01-budget');
  await proactive.focus();
  await page.keyboard.press('Space');
  await page.getByText('读取已授权资料并调用模型，可能产生费用。').waitFor();
  await page.getByText('月预算 · 10 百万 Token').waitFor();
  assert.deepEqual(await page.evaluate('window.calls'), []);
  await capture('02-first-grant');
  await button('取消').click();
  assert.equal(await proactive.getAttribute('aria-checked'), 'false');
  await proactive.click();
  await button('允许').click();
  await proactive.click();
  await proactive.click();
  assert.equal(await proactive.getAttribute('aria-checked'), 'true');
  assert.equal(await button('允许').count(), 0);
  assert.deepEqual(await page.evaluate('window.calls'), [
    { op: 'update', patch: { proactive: true, proactiveConsent: 'granted' } },
    { op: 'update', patch: { proactive: false } },
    { op: 'update', patch: { proactive: true }, reuseProactiveGrant: true },
  ]);

  await page.evaluate("window.draw('应用与服务')");
  const sources = page.getByRole('combobox', { name: '切换资料来源' });
  await sources.selectOption('browser');
  await button('修改范围').click();
  assert.equal(await button('核对范围').isEnabled(), false);
  await button('取消').click();
  await page.evaluate("window.draw('应用与服务', true)");
  await sources.selectOption('browser');
  await page.getByRole('alert').getByText('页面读取失败').waitFor();
  await page.setViewportSize({ width: 340, height: 720 });
  await capture('03-source-failed-narrow');
  await button('重新连接').click();
  await button('核对范围').click();
  await page.getByRole('group', { name: '确认浏览器读取范围？' }).getByText('https://example.invalid/agenda').waitFor();
  await capture('04-source-reconnect-review-narrow');
  assert.deepEqual(await page.evaluate('window.calls'), []);
  await button('确认范围').click();
  await button('撤销授权').click();
  assert.deepEqual(await page.evaluate('window.calls'), [
    { op: 'source', kind: 'browser', enabled: true, scope: 'https://example.invalid/agenda' },
    { op: 'source', kind: 'browser', enabled: false, scope: '' },
  ]);
  await page.getByText('请先授权读取').waitFor();
  await capture('05-source-revoked-narrow');
  assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), true);

  await page.setViewportSize({ width: 620, height: 720 });
  await page.evaluate("window.draw('数据管理')");
  const deletion = page.getByRole('dialog', { name: '清除范围' });
  await deletion.getByText('没有匹配记录').waitFor();
  assert.equal(await page.getByRole('heading', { name: '清除个人数据', exact: true }).count(), 1);
  assert.equal(await deletion.getByText('永久删除').count(), 0);
  assert.equal(await button('复核删除范围').isEnabled(), false);
  await capture('06-data-empty');

  await page.setViewportSize({ width: 340, height: 720 });
  await page.evaluate("window.draw('数据管理', false, true)");
  await deletion.getByText('助理记忆（含历史版本）').waitFor();
  assert.equal(await page.getByRole('heading', { name: '清除个人数据', exact: true }).count(), 1);
  assert.equal(await deletion.getByText('本机索引', { exact: false }).count(), 0);
  await deletion.getByText('清除不推荐规则后，相关内容可能再次出现').waitFor();
  await capture('07-data-review-narrow');
  await button('复核删除范围').click();
  const confirmation = page.getByRole('alertdialog', { name: '确认清除个人数据？' });
  await confirmation.getByText('永久删除').waitFor();
  await capture('08-data-confirm-narrow');
  await page.keyboard.press('Escape');
  await deletion.waitFor();
  assert.deepEqual(await page.evaluate('window.calls'), [
    { op: 'data', action: 'preview', previewFor: 'delete', kinds: ['memories'], includeProfile: true },
  ]);
  assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), true);
});
