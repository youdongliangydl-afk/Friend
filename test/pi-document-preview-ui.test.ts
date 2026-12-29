import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { DOCUMENT_PREVIEW_NOTICE } from '../src/pi/document-preview';
import { contrast, themePatch } from '../src/pi/renderer/appearance-palettes';

// Exercise the real Workbench toolbar, including the location and file-tree
// controls. A standalone document without these siblings has more room.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('PDF text preview keeps actions horizontal and notices legible in a split or expanded desk', async t => {
  const bundle = await build({
    bundle: true, write: false, outdir: 'memory', jsx: 'automatic', loader: { '.svg': 'dataurl', '.woff2': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { desktopDefaults } from './src/pi/preferences';
      import { applyAppearance } from './src/pi/renderer/Appearance';
      import { Workbench } from './src/pi/renderer/Workbench';
      import './src/pi/renderer/app.css';
      import './src/pi/renderer/delivery-reader.css';
      import './src/pi/renderer/work-desk.css';
      const path = '资料.pdf';
      const data = document.createElement('canvas').toDataURL();
      window.friendPi = {
        documentPreview: async () => ({path, name:path, kind:'pdf', label:'PDF', summary:'PDF 正文 · 3 页',
          hash:'test', notice:${JSON.stringify(DOCUMENT_PREVIEW_NOTICE)},
          sections:[1,2,3].map(n => ({id:'page-'+n, title:'第 '+n+' 页', blocks:[{kind:'paragraph',text:'PAGE '+n}]}))}),
        workPdfPage: async (_, {page}) => ({hash:'test', page, pageCount:3, data})
      };
      window.addEventListener('set-theme', e => applyAppearance({...desktopDefaults, ...e.detail}));
      createRoot(document.getElementById('root')).render(
        <div className="pi-app pi-sidebar-hidden" data-workspace-mode="work">
          <div className="pi-content" data-work-studio>
            <div className="pi-right-panel" style={{maxWidth:'none',padding:0,height:700}}>
              <Workbench selection={{tab:'files',path}} view={{session:{id:'one'},messages:[]}}
                prefs={desktopDefaults} memory={{}} tree={{visible:false}} navigate={()=>{}}/>
            </div>
          </div>
        </div>
      );
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline:true, serviceWorkers:'block', viewport:{width:1312,height:880} });
  page.setDefaultTimeout(4000);
  await page.setContent('<!DOCTYPE html><div id="root"></div>');
  await page.addStyleTag({content:bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text});
  await page.addScriptTag({content:bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text});
  const panel = page.locator('.pi-right-panel');
  const read = page.getByRole('button', {name:'阅读原页'});
  const notice = page.getByRole('note');
  const hex = (rgb: string) => '#' + rgb.match(/\d+/g)!.map(v => Number(v).toString(16).padStart(2,'0')).join('');
  for (const name of ['air','night'] as const) {
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('set-theme', {detail})), themePatch(name));
    for (const width of [440, 1080, 320]) {
      await panel.evaluate((el, w) => (el as HTMLElement).style.width = w+'px', width);
      const layout = await read.evaluate(button => {
        const toolbar = button.parentElement!;
        const text = document.createRange();
        text.selectNodeContents(button.lastChild!);
        const box = toolbar.getBoundingClientRect();
        return { lines:text.getClientRects().length, fits:toolbar.scrollWidth <= toolbar.clientWidth,
          clear:box.bottom <= document.querySelector('.dp-head')!.getBoundingClientRect().top };
      });
      assert.deepEqual(layout, {lines:1, fits:true, clear:true}, name + ' ' + width);
      const [fg,bg] = await notice.evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
      assert.ok(contrast(hex(fg),hex(bg)) >= 4.5, [name, width, fg, bg].join(' / '));
    }
    await page.getByRole('button', {name:'第 2 页', exact:true}).click();
    await read.click();
    await page.getByRole('img', {name:'资料.pdf 第 2 页'}).waitFor();
    await page.getByRole('button', {name:'下一页'}).click();
    await page.getByRole('img', {name:'资料.pdf 第 3 页'}).waitFor();
    await page.getByRole('button', {name:'关闭预览'}).click();
    assert.equal(await page.locator('.dp-section').getAttribute('data-document-section'), 'page-2');
    assert.equal(await notice.innerText(), DOCUMENT_PREVIEW_NOTICE);
  }
});
