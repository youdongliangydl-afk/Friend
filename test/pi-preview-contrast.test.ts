import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Locator } from 'playwright-core';
import { contrast, featured, themePatch } from '../src/pi/renderer/appearance-palettes';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('table actions, PDF paging and the active thumbnail stay readable across themes', async t => {
  const bundle = await build({
    bundle: true, write: false, outdir: 'memory', jsx: 'automatic', loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { desktopDefaults } from './src/pi/preferences';
      import { applyAppearance } from './src/pi/renderer/Appearance';
      import { ChatTable, WorkTable } from './src/pi/renderer/ChatTable';
      import { WorkPdfDialog } from './src/pi/renderer/PdfReader';
      import './src/pi/renderer/app.css';
      import './src/pi/renderer/app-chat.css';
      import './src/pi/renderer/delivery-reader.css';
      window.addEventListener('set-theme', e => applyAppearance({...desktopDefaults, ...e.detail}));
      const data = document.createElement('canvas').toDataURL();
      window.friendPi = { workPdfPage: async (_, {page}) => ({
        hash: 'test', page, pageCount: 3, data, thumbnails: {1:data, 2:data, 3:data}
      }) };
      function Example() {
        const [tab, open] = useState(), [pdf, show] = useState(false);
        const message = {id:'one', role:'assistant', text:'|列|值|\\n|---|---|\\n|早场|16|'};
        return <div className="pi-app" data-workspace-mode="work">
          <div className="pi-message" data-message-id={message.id}>
            <ChatTable table={{header:['列','值'], rows:[['早场','16']]}} open={open}>早场 16</ChatTable>
            {tab && <WorkTable message={message} id={tab.tableKey} back={() => open()}/>}
            <button onClick={() => show(true)}>资料.pdf</button>
            {pdf && <WorkPdfDialog sessionId="one" path="资料.pdf" initial={1} close={() => show(false)}/>}
          </div>
        </div>;
      }
      createRoot(document.getElementById('root')).render(<Example/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(4000);
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const check = async (control: Locator) => {
    const result = await control.evaluate(node => {
      const css = getComputedStyle(node);
      const ctx = document.createElement('canvas').getContext('2d')!;
      // Include the control's fill over its actual ancestors, even when translucent.
      const layers: string[] = [];
      for (let p: Element | null = node; p; p = p.parentElement) layers.unshift(getComputedStyle(p).backgroundColor);
      for (const color of layers) { ctx.fillStyle = color; ctx.fillRect(0,0,1,1); }
      const background = Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3));
      ctx.globalAlpha = Number(css.opacity);
      ctx.fillStyle = css.color;
      ctx.fillRect(0,0,1,1);
      const foreground = Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3));
      return { foreground, background, hover: node.matches(':hover'), disabled: node.matches(':disabled'),
        theme: document.documentElement.dataset.appearanceStyle };
    });
    const hex = (rgb: number[]) => '#' + rgb.map(c => c.toString(16).padStart(2,'0')).join('');
    const ratio = contrast(hex(result.foreground), hex(result.background));
    assert.ok(ratio >= (result.disabled ? 3 : 4.5), control + ' ' + JSON.stringify(result));
  };
  const tabTo = async (control: Locator) => {
    await page.keyboard.press('Tab');
    assert.ok(await control.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
    await check(control);
  };
  for (const name of featured) {
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('set-theme', { detail })), themePatch(name));
    await page.mouse.move(1,1);
    const open = button('在工作台查看');
    for (const control of [button('复制表格'), button('放大表格'), open]) await check(control);
    await button('放大表格').focus();
    await tabTo(open);
    await page.keyboard.press('Enter');
    const back = button('回到对话');
    await check(back);
    await page.locator('.rt-work tbody').getByText('早场').waitFor();
    await back.hover();
    await check(back);
    await back.click();
    await button('资料.pdf').click();
    const prev = button('上一页'), next = button('下一页');
    assert.ok(await prev.isDisabled());
    await check(prev);
    await button('转到第 2 页').click();
    await page.mouse.move(1,1);
    await check(page.locator('.pdf-spread [aria-current=page] small').filter({ hasText: '2' }));
    await page.getByLabel('缩放').focus();
    await tabTo(prev);
    for (const control of [prev, next]) {
      assert.ok(await control.isEnabled());
      await check(control);
      await control.hover();
      await check(control);
    }
    await next.click();
    assert.ok(await next.isDisabled());
    await check(next);
    await page.keyboard.press('Escape');
    await page.locator('.pdf-reader').waitFor({ state: 'detached' });
  }
});
