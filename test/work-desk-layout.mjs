// Run with node --import tsx test/work-desk-layout.mjs.
// Exercise the real toolbar and file-list markup at the desktop breakpoints.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { coverWorkChat } from '../src/pi/renderer/work-content.ts';
import { chromium } from 'playwright-core';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';

const styles = registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? {format:'module', source:'', shortCircuit:true} : next(url,context);
} });
const { WorkTools } = await import('../src/pi/renderer/WorkTools.tsx');
const { WorkFileList } = await import('../src/pi/renderer/WorkFileList.tsx');
styles.deregister();
const noop = () => {};
const data = ['交付文档.md','效果页.html','较长文件名'.repeat(30) + '.txt'];
const view = {session:{title:'工作台验证',workspace:'/fixture'},messages:[{id:'start', role:'user'},
  ...data.map(file=>({file,role:'tool',applied:true}))]};
const tabs = render(h(WorkTools, {active:true,
  controls:{selected:'files', browse:noop,changes:noop,terminal:noop,side:noop,sidePending:false},
  items:data.map((title,i)=>({id:'file'+i, kind:i===1?'browser':'files', title, selected:i===0, onSelect:noop, onClose:noop}))}));
const rows = render(h(WorkFileList,{view, files:[], dir:'', onOpen:noop, onProject:noop, onDir:noop}));
const css = ['workbench','work-tab-manager','work-air','app','app-chat','ordinary-shell','work-studio','work-polish','work-focus',
  'work-layout','work-desk'].map(name=>readFileSync(new URL('../src/pi/renderer/'+name+'.css', import.meta.url),'utf8')
    .replace(/@import [^;]+;/g,'')).join('\n');
const markup = `<!doctype html><style>${css}</style>
  <div class="pi-app" data-workspace-mode="work"><div></div>
    <main class="pi-content" data-work-studio style="--pane-width:clamp(402px,33.5vw,650px)">
      <header class="pi-titlebar"></header>
      <div class="pi-main-layout">
        <div class="pi-chat-area pi-ordinary-chat">
          <div class="timeline" style="flex:1;overflow:auto"><div style="height:2000px">历史消息</div></div>
          <textarea>已有草稿</textarea>
        </div>
        <button class="pi-workbench-shade"></button>
        <aside class="pi-right-panel">
          <div class="studio-head">${tabs}
            <div class="studio-actions"><button class="pi-icon-button pi-fit-panel">+</button><button class="pi-icon-button pi-workbench-toggle">×</button></div>
          </div>
          <aside class="pi-workbench"><div class="pwb-content"><div class="pwb-body">${rows}</div></div></aside>
        </aside>
      </div>
    </main>
  </div>`;
const browser = await chromium.launch({channel:'chrome', headless:true});
try {
  const page = await browser.newPage({offline:true});
  await page.setContent(markup);
  for (const width of [1440,1280,1180,1140,1000,900,720]) {
    const wideSidebar = width === 1180;
    await page.setViewportSize({width,height:800});
    const available = await page.locator('.pi-app').evaluate((app, wideSidebar) => {
      if (wideSidebar) app.style.gridTemplateColumns='350px minmax(0,1fr)';
      else app.style.removeProperty('grid-template-columns');
      return app.querySelector('main').clientWidth;
    }, wideSidebar);
    const geometry=await page.evaluate(narrow => {
      const get = name=>document.querySelector(name);
      const rect = name=>get(name).getBoundingClientRect();
      get('main').classList.toggle('has-desk',!narrow);
      get('main').toggleAttribute('data-studio-drawer',narrow);
      const panel=get('.pi-right-panel');
      panel.hidden=true;
      const timeline=get('.timeline');
      timeline.scrollTop=339;
      const original=rect('.pi-chat-area').width;
      panel.hidden=false;
      const open=rect('.pi-chat-area').width;
      const result={
        original,open,tools:rect('.studio-tools').height,
        files:rect('.work-content-strip').top,
        panel:rect('.pi-right-panel').width, left:rect('.pi-right-panel').left,
        top:rect('.pi-right-panel').top, list:rect('.desk-files').top,
        toolbarOverflow:get('.studio-tools').scrollWidth-get('.studio-tools').clientWidth,
        overflow:get('.pwb-body').scrollWidth-get('.pwb-body').clientWidth,
        visible:document.elementFromPoint(rect('.pi-workbench-toggle').x+8,rect('.pi-workbench-toggle').y+8)
          ?.closest('button')===get('.pi-workbench-toggle')
      };
      panel.hidden=true;
      return {...result,scroll:timeline.scrollTop,draft:get('textarea').value};
    }, coverWorkChat(width, available));
    console.log(width, geometry);
    assert.ok(geometry.tools >= 55 && geometry.files >= geometry.tools && geometry.list > 110);
    assert.equal(geometry.overflow,0);
    assert.equal(geometry.toolbarOverflow,0);
    assert.equal(geometry.visible,true);
    assert.equal(geometry.scroll,339);
    assert.equal(geometry.draft,'已有草稿');
    if (width <= 1140 || wideSidebar) assert.equal(geometry.original,geometry.open);
    else assert.ok(Math.abs(width*.335 - geometry.panel)<1);
  }
} finally {
  await browser.close();
}
