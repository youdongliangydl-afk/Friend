import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deliveryInputs, loadDeliveryView } from '../src/pi/delivery-view';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { verificationDocuments, verifyPersonalDelivery, type ObjectiveReview } from '../src/pi/personal-verification';
import { pdfProjection } from '../src/pi/pdf-projection';
import { conclusionEnd, sourceParagraph } from '../src/pi/verified-location';
import { DeliveryReader, VerificationReceipt } from '../src/pi/renderer/DeliveryReader';
import type { ReceiptCard } from '../src/pi/renderer/assistant-desk';
import type { Message } from '../src/pi/shared';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const at = 42;
const ref = { reportId: 'summary', taskId: 'planning', runId: 'final' };
const sessionId = 'work';
const matterId = 'meeting';
function read(path: string, content: string, pdf = false): Message {
  const hash = sha(pdf ? 'file bytes' : content);
  return { id:path, entryId:path, role:'tool', tool:'read', outcome:'ok', at, file:path, hash,
    text:JSON.stringify({ path, content, offset:0, sha256: hash, size:Buffer.byteLength(content),
      ...(pdf && {documentText:{kind:'pdf',sha256:sha(content)}}) }) };
}
function sample() {
  const file = {sessionId, runId:ref.runId, version:'result', path:'note.md', snapshotAvailable:true, at};
  const after = '已检查最新资料。';
  const messages: Message[] = [
    read('时间.pdf', '--- 第 1 页 ---\n介绍\n\n--- 第 2 页 ---\n下午两点开始。', true),
    read('地点.txt', '上一段。\r\n\r\n南门大厅。\r\n地铁站旁。'),
    {role:'tool',tool:'write', id:file.version, entryId:file.version, at, text:'', file:file.path,
      applied:true, after, afterHash:sha(after)},
  ];
  const inputSources = deliveryInputs(messages,[file]);
  const item = {...ref, title:'内部名称', summary:'内部摘要', files:[file], sessionId, matterId, inputSources, readSources:[]};
  const report: PersonalDeliveryReport = { id:ref.reportId, delegationId:'all', at, items:[item] };
  const card = { task:{id:ref.taskId, sessionId, matterId, files:item.files}, status:'done', runId:ref.runId,
    files:item.files } as ReceiptCard;
  const review: ObjectiveReview = {conclusion:'活动下午两点开始。地点在南门大厅。',basis:[
    {taskId:ref.taskId, version:file.version, quote:after},
    {taskId:ref.taskId, version:inputSources[0].version, page:2, quote:'下午两点开始'},
    {taskId:ref.taskId, version:inputSources[1].version, quote:'南门大厅'},
  ]};
  const verify = () => verifyPersonalDelivery(report, {review, goal:'核对地点和时间', ownerId:'owner',
    tasks:[{...ref, inputs:inputSources.map(v=>v.path)}], documents:verificationDocuments(item,messages)});
  report.verification = verify();
  const render = (readOnly = false) => renderToStaticMarkup(h(DeliveryReader, {
    readOnly, reports:new Map([[report.id,[card]]]), onSupplement:()=>assert.fail('render does not change a draft'),
    children:h(VerificationReceipt,{report}),
  }));
  return {messages,item,report,card,review,render,verify};
}

test('verified PDF pages and text paragraphs follow exactly the sentences they support', async t => {
  const {messages,item,report,review,render,verify} = sample();
  assert.equal(report.verification?.state,'verified');
  const html = render();
  assert.match(html,/活动下午两点开始。<button[^>]*>时间.pdf · 第 2 页.*地点在南门大厅。<button[^>]*>地点.txt · 第 2 段/s);
  assert.doesNotMatch(html,/地铁站旁|内部摘要|内部名称/);
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const view = await loadDeliveryView(db,ref,()=>({item,messages,stamp:'same',canRework:false}));
  const pdf = view.documents.find(doc=>doc.path==='时间.pdf')!;
  assert.equal(pdf.pageCount,2);
  assert.equal(pdf.complete,false);
  assert.equal(pdf.rows.find(row=>row.page===2)?.cells[0],'下午两点开始。');
  review.basis[1].page = 1;
  assert.equal(verify().state,'incomplete');
});

test('ambiguous excerpts, inferred page gaps and stale grants cannot introduce misleading citations', () => {
  assert.equal(conclusionEnd('上午九点，下午九点。','九点'), undefined);
  assert.equal(conclusionEnd('总计 145 分钟。','45'), undefined);
  assert.equal(sourceParagraph('第一段\r\n\r\n第二段',[3]),2);
  assert.equal(pdfProjection('--- 第 1 页 ---\n甲\n\n--- 第 3 页 ---\n乙'),undefined);
  const {card,render} = sample();
  card.task.takeover = true;
  card.task.projectParticipation = {withdrawn:true} as NonNullable<typeof card.task.projectParticipation>;
  assert.doesNotMatch(render(), /class="pa-pin"/);
});

test('a required missing item keeps existing outputs visible without granting, sending or resuming', () => {
  const {review,report,render,verify,card} = sample();
  review.issues = [{kind:'missing', detail:'还需要场地联系人姓名。'}];
  report.verification = verify();
  assert.match(render(), /已保留.*1 份成果文件.*还缺什么.*场地联系人姓名.*现在补充/s);
  assert.doesNotMatch(render(),/已发送|已获授权|class="pa-pin"/);
  assert.doesNotMatch(render(true),/现在补充/);
  card.task.currentRunId = 'later';
  assert.doesNotMatch(render(),/现在补充/);
});

// Optional offline component pass. The mounted controls call the same bound
// receipt reader and the same PDF page reader as the desktop IPC handlers.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('read cited pages and paragraphs, supplement the right matter, open a chat table in Work and resume a PDF', async t => {
  const { build } = await import('esbuild');
  const { chromium } = await import('playwright-core');
  const { WorkspaceFiles } = await import('../src/tools/files');
  const { fileURLToPath } = await import('node:url');
  const { readWorkPdfPage } = await import('../src/pi/work-pdf');
  const { messages, item, report, card, review, verify } = sample();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const workspace = () => new WorkspaceFiles(fileURLToPath(new URL('./fixtures/',import.meta.url)));
  review.issues = [{kind:'missing', detail:'还需要场地联系人姓名。'}];
  const incomplete = { ...report, verification:verify() };
  const browser = await chromium.launch({ executablePath, headless:true, args:[
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:910,height:690}, offline:true, serviceWorkers:'block' });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(12_000);
  await page.exposeFunction('readReport', (q: unknown) =>
    loadDeliveryView(db,q,()=>({item,messages,stamp:'same',canRework:false})));
  await page.exposeFunction('readPdf', (id: string, request: import('../src/pi/shared').WorkPdfRequest) => {
    assert.equal(id, sessionId);
    return readWorkPdfPage(request,workspace,() => []);
  });
  const text = ['|组别|分钟|编号|地点|备注|流程|日期|项目|人数|', '|---|---|---|---|---|---|---|---|---|',
    ...Array.from({length:60},(_,i) => '|'+(i%2?'上午':'下午')+'|'+(i+1)+'|00'+i+'|A|无|A|周一|会议|1|')].join('\n');
  const bundle = await build({bundle:true,write:false,jsx:'automatic',target:'es2023',outdir:'memory',
    define:{'process.env.NODE_ENV':'"production"'},
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { Markdown } from './src/renderer/ui';
      import { DeliveryReader, VerificationReceipt } from './src/pi/renderer/DeliveryReader';
      import { Workbench } from './src/pi/renderer/Workbench';
      import { WorkPdfDialog } from './src/pi/renderer/PdfReader';
      import './src/pi/renderer/delivery-reader.css';
      import './src/pi/renderer/personal-evolution.css';
      const report=${JSON.stringify(report)}, missing=${JSON.stringify(incomplete)};
      const reports = new Map([[report.id,[${JSON.stringify(card)}]]]);
      const msg = {role:'assistant',id:'answer',text:${JSON.stringify(text)}};
      window.friendPi = {deliveryView:readReport, workPdfPage:readPdf};
      function App() {
        const [current, show] = useState(report);
        const [selection, open] = useState();
        const [pdf, read] = useState(false);
        return <main className="pi-manager-chat">
          <DeliveryReader reports={reports} onOpenTable={open} readOnly={false} onSupplement={id=>window.chosen=id}>
            <VerificationReceipt report={current} />
            <button type="button" onClick={()=>show(missing)}>缺件</button>
            <button type="button" onClick={()=>read(true)}>打开文件</button>
            {pdf && <WorkPdfDialog sessionId="work" path="pdf-two-page.pdf" close={()=>read(false)} />}
            {!selection && <div className="pi-message" data-message-id="answer"><Markdown text={msg.text}/></div>}
          </DeliveryReader>
          {selection && <div style={{width:470,height:520}}><Workbench view={{session:{id:'work'},messages:[msg]}}
            selection={selection} tree={{}} prefs={{}} memory={{}} onPlanBack={()=>open(undefined)}/></div>}
        </main>;
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    `}});
  await page.setContent(`<style>
    *{box-sizing:border-box}body{margin:0}button{background:none;color:inherit;border:0;font:inherit}
    :root{font:14px system-ui;--pi-paper:Canvas;--pi-ink:CanvasText;--pi-line:#dde6ef;--pi-secondary:#496586}
    ${bundle.outputFiles.find(f=>f.path.endsWith('.css'))!.text}
  </style><div id="root"></div>`);
  await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
  const capture = async (name: string) => {
    const dir = process.env.FRIEND_PREVIEW_SCREENSHOTS;
    if (dir) await page.screenshot({path:dir + '/' + name + '.png', animations:'disabled'});
  };
  const button = (name:string) => page.getByRole('button',{name, exact:true});
  await capture('reader-links');
  await button('时间.pdf · 第 2 页').click();
  await page.locator('dialog .fr-lines').getByText('下午两点开始。',{exact:true}).waitFor();
  await button('关闭交付预览').click();
  await button('地点.txt · 第 2 段').click();
  await page.locator('dialog td[data-selected=true]').filter({hasText:'南门大厅。'}).waitFor();
  await button('关闭交付预览').click();
  await button('缺件').click();
  await capture('reader-missing');
  await button('现在补充').click();
  assert.equal(await page.evaluate('window.chosen'),matterId);
  await button('放大表格').click();
  const scroll = page.locator('.rt-scroll');
  await scroll.waitFor();
  const subtotal = scroll.locator('tfoot td').nth(1);
  assert.equal(await subtotal.innerText(),'1830');
  await page.getByLabel('筛选行').fill('上午');
  assert.equal(await subtotal.innerText(),'930');
  await page.getByText(/当前 30 \/ 60 行/).waitFor();
  const frozen = await scroll.evaluate(node => {
    const cell = node.querySelector('tbody td')!;
    const heading = node.querySelector('thead th')!;
    const footer = node.querySelector('tfoot td')!;
    const before = [cell.getBoundingClientRect().x, heading.getBoundingClientRect().y, footer.getBoundingClientRect().bottom];
    node.scrollTo(120,160);
    const after = [cell.getBoundingClientRect().x, heading.getBoundingClientRect().y, footer.getBoundingClientRect().bottom];
    return {before, after, x:node.scrollLeft, y:node.scrollTop};
  });
  assert.ok(frozen.x > 0 && frozen.y > 0);
  assert.deepEqual(frozen.after, frozen.before);
  await capture('reader-frozen');
  await button('回到对话').click();
  await button('打开文件').click();
  await button('转到第 2 页').click();
  const target = page.getByRole('img',{name:'pdf-two-page.pdf 第 2 页'});
  await target.waitFor();
  await target.evaluate(node => (node as HTMLImageElement).decode());
  await capture('reader-work-pdf');
  await page.keyboard.press('Escape');
  await button('打开文件').click();
  await target.waitFor();
  await button('关闭预览').click();
  assert.deepEqual(errors,[]);
});
