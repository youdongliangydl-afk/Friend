import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AssistantWorkAccess, type AssistantWorkHost } from '../src/pi/assistant-work-access';
import { deliveryInputs, loadDeliveryView } from '../src/pi/delivery-view';
import { sourceRows } from '../src/pi/delivery-source-rows';
import { deliveryTableSummary } from '../src/pi/delivery-table-summary';
import type { PersonalDeliveryItem } from '../src/pi/personal-delivery';
import type { Message, Session, Task } from '../src/pi/shared';
import { deliveryReadingPage, rememberDeliveryPage } from '../src/pi/renderer/delivery-reading-position';
import { originalPage, previewRequest } from '../src/pi/renderer/use-delivery-page';

const { renderPdf } = await import(new URL('./fixtures/friend-delivery/changes/pdf-export.mjs', import.meta.url).href);
const pdf: string = renderPdf(['tea', 'milk', 'pear'].map((product, i) => ({ product, id: i, count: i + 1, price: 4 })));
const csv = '\uFEFF组别,件数,金额\r\n"甲,组",2,20\r\n"乙\n组",5,30\r\n合计,7,50\r\n';
const ref = { reportId: 'report', taskId: 'task', runId: 'run' };
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
function file(path: string, version: string) {
  return { path, version, runId: ref.runId, at: 3, sessionId: 'work', snapshotAvailable: true };
}
const report = file('products.pdf', 'report-file'), totals = file('groups.csv', 'totals');
const write = (f: typeof report, after: string): Message => ({
  role: 'tool', tool: 'write', at: 2, id: f.version, applied: true, file: f.path, text: '', after, afterHash: hash(after),
});
const messages = [write(report, pdf), write(totals, csv)];

test('visible receipt cards count the bound PDF and CSV without disclosing original text, rendering pages or loading sources', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const source = 'item,quantity\nitem1,5';
  const read: Message = { role: 'tool', tool: 'read', id: 'read', entryId: 'read', at: 1, hash: hash(source),
    outcome: 'ok', file: 'input.csv', text: JSON.stringify({ path: 'input.csv', offset: 0, content: source,
      size: Buffer.byteLength(source), sha256: hash(source) }) };
  const files = [report, totals];
  const item: PersonalDeliveryItem = { taskId: ref.taskId, runId: ref.runId, sessionId: report.sessionId, matterId: 'm',
    readSources: [], files, title: '结果', summary: '完成', inputSources: deliveryInputs([read], files) };
  assert.equal(item.inputSources?.length, 1);
  const binding = { item, messages: [read, ...messages], stamp: 'published', canRework: true };
  const preview = { version: report.version, page: 2 };
  const summary = await loadDeliveryView(db, { ...ref, summaryOnly: true, preview }, () => binding);
  assert.deepEqual(summary.documents.map(d => d.previewLabel), ['2 页', '2 组明细 · 1 行合计']);
  assert.ok(summary.documents.every(d => !d.pageImage && !d.complete && !d.rows.length));
  assert.ok(!summary.previous && !summary.body && !summary.canRework);
  const view = await loadDeliveryView(db, { ...ref, preview }, () => binding);
  assert.equal(view.documents[0].pageImage?.page, 2);
  assert.match(view.documents[0].pageImage!.data, /^data:image\/png;base64,/);
  assert.equal(view.documents[2].role, 'source');
  assert.match(view.documents[0].rows.filter(r => r.page === 2).map(r => r.cells).join(' '), /pear/);
  const damaged = messages.map(m => ({ ...m, after: 'changed' }));
  const stale = await loadDeliveryView(db, { ...ref, summaryOnly: true }, () => ({ ...binding, messages: damaged }));
  assert.ok(stale.documents.every(d => !d.previewLabel));
});

test('page numbers apply to the exact PDF version only, and explicit jumps take precedence', () => {
  const entry = { ...ref, file: report };
  const doc = { ...report, pageCount: 2, complete: true, role: 'result' as const, rows: [] };
  assert.equal(originalPage(entry, doc), 1);
  rememberDeliveryPage(ref.reportId, ref.taskId, report, 2, 2);
  for (const bad of [0, -1, 1.5, 3]) rememberDeliveryPage(ref.reportId, ref.taskId, report, bad, 2);
  assert.equal(originalPage(entry, doc), 2);
  assert.deepEqual(previewRequest(entry), { version: report.version, page: 2 });
  assert.equal(previewRequest({ ...entry, page: 1 })?.page, 1);
  assert.equal(originalPage(entry, { ...doc, pageCount: 1 }), 1);
  assert.equal(originalPage(entry, { ...doc, role: 'source' }), 1);
  for (const other of [{ ...doc, version: 'v2' }, { ...doc, path: 'other.pdf' }])
    assert.equal(originalPage(entry, other), 1);
  assert.equal(deliveryReadingPage('another', ref.taskId, report), undefined);
  assert.equal(deliveryReadingPage(ref.reportId, 'another', report), undefined);
  assert.equal(previewRequest({ ...entry, file: totals }), undefined);
});

function work(files = [report, totals]) {
  const session = (id: string, props: Partial<Session>): Session => ({
    id, title: '测试', kind: 'assistant', workspace: '/fixtures/example', created: 1, updated: 3, model: 'fixture',
    permission: 'ask', pinned: false, archived: false, status: 'idle', ...props,
  });
  const task: Task = { id: ref.taskId, sessionId: 'work', matterId: 'item', title: '统计', topic: '本轮',
    goal: '生成', status: 'done', summary: '已交付', created: 1, updated: 3, currentRunId: ref.runId,
    workspace: '/fixtures/example', delegationId: 'd', takeover: false, pending: [], files,
    runs: [{ at: 1, id: ref.runId, status: 'done', summary: '完成', delegationId: 'd', sessionId: 'work' }],
  };
  const sessions = [session('owner', {}), session('work', { kind: 'task', managed: true, temporary: true, taskId: task.id })];
  const host: AssistantWorkHost = {
    catalogScope: 'example', snapshot: () => ({ assistantId: 'owner', sessions, tasks: [task], matters: [] }),
    messages: () => messages, reports: () => [], readable: () => true, temporaryMatters: () => new Set(['item']),
    deliveryView: () => assert.fail('result files cannot borrow source access'), archiveText: () => assert.fail('binary file'),
  };
  const request = (f: typeof report) => ({ op: 'savedFile' as const, ownerId: 'owner', itemId: 'item',
    sessionId: f.sessionId, version: f.version, path: f.path });
  return { host, access: new AssistantWorkAccess(host), request };
}

test('Work PDF output is a single inert raster, never raw bytes, including after a malformed file or revoked grant', async () => {
  const { access, request, host } = work();
  const query = request(report);
  const first = await access.handle(query);
  const second = await access.handle({ ...query, page: 2 });
  assert.equal(first.pdf?.page, 1);
  assert.equal(second.pdf?.page, 2);
  assert.equal(first.pdf?.pageCount, 2);
  assert.notEqual(first.pdf?.data, second.pdf?.data);
  assert.doesNotMatch(JSON.stringify(first), /%PDF-|private|afterHash/);
  for (const page of [0, -1, 2.5, 1e10, '2', null]) await assert.rejects(access.handle({ ...query, page }));
  const wrong = await access.handle({ ...query, page: 3 });
  assert.ok(!wrong.pdf && wrong.reason);
  host.messages = () => [write(report, '%PDF-1.4\ninvalid object')];
  const bad = await access.handle(query);
  assert.ok(!bad.pdf && bad.reason);
  assert.doesNotMatch(JSON.stringify(bad), /%PDF-|invalid object/);
  host.messages = () => messages;
  const pending = access.handle(query);
  host.readable = () => false;
  await assert.rejects(pending, /暂时无法查看/);
});

test('Work rechecks current archive and bytes after asynchronous PDF rendering', async () => {
  const archived = file('signed.pdf', 'delivery-' + 'a'.repeat(64));
  const { access, request, host } = work([archived]);
  const valid = readFileSync(new URL('./fixtures/pdf-two-page.pdf', import.meta.url));
  host.archivePdf = () => valid;
  const second = await access.handle({ ...request(archived), page: 2 });
  assert.match(second.pdf!.data, /^data:image\/png;base64,/);
  const pending = access.handle(request(archived));
  host.archivePdf = () => Buffer.from(pdf);
  await assert.rejects(pending, /暂时无法查看/);
});

test('Work CSV preserves raw quoted line breaks, physical line numbers and total rows without mislabelling repeated groups', async () => {
  const { access, request } = work();
  const table = await access.handle(request(totals));
  assert.equal(table.kind, 'text');
  assert.equal(table.text, csv);
  assert.deepEqual(table.rows?.map(r => r.row), [1, 2, 3, 5]);
  assert.equal(table.rows![1].cells[0], '甲,组');
  assert.equal(table.rows![2].cells[0], '乙\n组');
  assert.equal(table.table?.totalRow, 5);
  assert.equal(table.table?.label, '2 组明细 · 1 行合计');
  await assert.rejects(access.handle({ ...request(totals), page: 1 }));
  const summary = (text: string) => deliveryTableSummary(sourceRows('data.csv', text));
  assert.equal(summary('group,x\nA,1\nA,3\ntotal,4')?.label, '2 行明细 · 1 行合计');
  assert.equal(summary('1,2\n3,4')?.label, '2 行');
  assert.equal(summary('a,b\n"bad,3'), undefined);
});

// Blank lines in a real CSV can make short tables have long physical row numbers.
const spacedCsv = csv.replace('\r\n', '\r\n'.repeat(9))
  .replace('\r\n"乙', '\r\n'.repeat(90) + '"乙')
  .replace('\r\n合计', '\r\n'.repeat(899) + '合计');

test('Work CSV line numbers retain two to four digits and an empty file has no synthetic rows', async () => {
  const { access, host, request } = work();
  host.messages = () => [write(totals, spacedCsv)];
  const result = await access.handle(request(totals));
  assert.deepEqual(result.rows?.map(row => row.row), [1, 10, 100, 1000]);
  assert.equal(result.table?.totalRow, 1000);
  host.messages = () => [write(totals, '')];
  const empty = await access.handle(request(totals));
  assert.equal(empty.rows, undefined);
  assert.equal(empty.table, undefined);
});

// Optional offline DOM pass. It mounts production components against the same
// receipt-bound host as above. No app profile, desktop session or server.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('Personal opens and resumes the real page, Work reads both formats without any manual verification or write controls', async t => {
  const { build } = await import('esbuild');
  const { chromium } = await import('playwright-core');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 780, height: 740 }, offline: true, serviceWorkers: 'block' });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(9000);
  const { access, host } = work();
  const task = host.snapshot().tasks[0];
  const item: PersonalDeliveryItem = { taskId: task.id, runId: ref.runId, sessionId: report.sessionId, matterId: 'item',
    title: task.title, summary: task.summary, readSources: [], files: task.files };
  const index = await access.handle({ op: 'list', ownerId: 'owner' });
  await page.exposeFunction('readWork', (q: unknown) => access.handle(q));
  let revoked = false;
  await page.exposeFunction('readReport', (q: unknown) =>
    loadDeliveryView(db, q, () => revoked ? undefined : { item, messages, stamp: 'bound', canRework: false }));
  const bundle = await build({ bundle: true, write: false, jsx: 'automatic', target: 'es2023',
    outdir: 'memory', define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { DeliveryReader, PersonalReportFiles } from './src/pi/renderer/DeliveryReader';
      import { AssistantWorkProject } from './src/pi/renderer/AssistantWorkProject';
      import './src/pi/renderer/assistant-shell.css';
      import './src/pi/renderer/delivery-reader.css';
      import './src/pi/renderer/assistant-work-project.css';
      import './src/pi/renderer/personal-voice.css';
      const task = ${JSON.stringify(task)}, index = ${JSON.stringify(index)};
      const cards = [{ task, runId:'run', status:'done', files: task.files }];
      const reports = new Map([['report', cards]]);
      const root = createRoot(document.querySelector('#root'));
      window.friendPi = { assistantWork: readWork, deliveryView: readReport };
      const handle = { current: null };
      window.currentReader = handle;
      root.render(<section className="pi-manager-chat">
        <DeliveryReader readerRef={handle} reports={reports} readOnly={false}
          onAskVersion={(t, f, r) => { window.asked = [t.id, f.path, f.version, r]; return true; }}>
          <PersonalReportFiles reportId="report" items={cards} openSource={() => {}} />
        </DeliveryReader>
      </section>);
      window.showWork = () => root.render(<AssistantWorkProject controller={{
        ownerId: index.ownerId, index, target: { ownerId: index.ownerId, projectId: index.projectId,
          location: {itemId:'item', taskId:'task', sessionId:'work'} }, visited: () => {},
      }} onSearch={() => {}} />);
    ` } });
  await page.setContent(`<style>
    * { box-sizing:border-box } body { margin:0; padding:16px; color:var(--pi-ink);background:var(--pi-paper); }
    :root { color-scheme:light; font: 14px system-ui; --pi-ink:CanvasText; --pi-paper:Canvas;
      --pi-secondary:GrayText; --pi-surface:light-dark(#f3f4f5,#303134); --pi-line:light-dark(#ddd,#666); }
    button { background:none; color:inherit; font:inherit; border:0; }
    .pi-content {height:90vh;display:flex;flex-direction:column} .pi-titlebar {display:flex}
    ${bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text}
  </style><div id="root"></div>`);
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const snap = async (name: string) => {
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const dir = process.env.FRIEND_PREVIEW_SCREENSHOTS;
    if (dir) await page.screenshot({ path: dir + '/' + name + '.png', animations: 'disabled' });
    assert.equal(await page.locator('dialog[open], .fr-file-card').evaluateAll(nodes =>
      nodes.some(node => node.scrollWidth > node.clientWidth + 1)), false, name);
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const paper = (n: number) => page.getByRole('img', { name: 'products.pdf 第 ' + n + ' 页' });
  await page.getByText('2 组明细 · 1 行合计', { exact:true }).waitFor();
  await page.getByText('2 页', { exact:true }).waitFor();
  await snap('cards');
  await page.locator('[data-file-path="products.pdf"]').click();
  await paper(1).waitFor();
  assert.equal(await page.locator('dialog:modal [aria-label="PDF 缩略图"] img').count(), 2);
  await button('转到第 2 页').click();
  await paper(2).waitFor();
  await page.keyboard.press('ArrowLeft');
  await paper(1).waitFor();
  await button('下一页').click();
  await paper(2).waitFor();
  await paper(2).evaluate(e => (e as HTMLImageElement).decode());
  await snap('personal-page-2');
  await button('提取文字').click();
  await page.locator('.fr-lines').getByText(/pear/).waitFor();
  assert.equal(await page.locator('[data-review-number],.fr-audit').count(), 0);
  await button('原页').click();
  await paper(2).waitFor();
  await button('关闭交付预览').click();
  await page.locator('[data-file-path="products.pdf"]').click();
  await paper(2).waitFor();
  await page.getByText('接着看上次的位置').waitFor();
  await page.setViewportSize({ width: 375, height: 610 });
  await page.evaluate('document.documentElement.style.colorScheme="dark"');
  await snap('resume-narrow');
  assert.equal(await page.locator('dialog[open]').count(), 1);
  const bounds = await button('回到主对话').boundingBox();
  assert.ok(bounds && bounds.y + bounds.height <= 610);
  assert.equal(await page.evaluate('window.currentReader.current.voiceNavigate({ kind:"page", page:1 },{},()=>true)'), 'opened');
  await paper(1).waitFor();
  revoked = true;
  await button('下一页').click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('dialog img, .fr-lines').count(), 0);
  await button('关闭交付预览').click();
  revoked = false;
  await snap('cards-narrow');
  await page.locator('.fr-file-ask').first().click();
  assert.deepEqual(await page.evaluate('window.asked'), ['task', report.path, report.version, 'report']);
  host.messages = () => [messages[0], write(totals, spacedCsv)];
  await page.evaluate('window.showWork()');
  await page.locator('[data-work-file][title="products.pdf"]').click();
  await paper(1).waitFor();
  await button('下一页').click();
  await paper(2).waitFor();
  await page.getByLabel('缩放').selectOption('150%');
  await page.getByLabel('缩放').selectOption('fit');
  await snap('work-pdf');
  assert.doesNotMatch(await page.locator('dialog').innerText(), /%PDF-|核对数字|指定修改/);
  await button('关闭预览').click();
  await page.locator('[data-work-file][title="groups.csv"]').click();
  await page.locator('tr[data-total]').waitFor();
  await snap('work-table');
  const lineNumbers = await page.locator('.aw-file th[scope=row]').evaluateAll(cells => cells.map(cell => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    const lines = new Set(Array.from(range.getClientRects()).filter(r => r.width).map(r => r.top));
    return [cell.textContent?.trim(), lines.size, cell.scrollWidth <= cell.clientWidth];
  }));
  assert.deepEqual(lineNumbers, ['1', '10', '100', '1000'].map(value => [value, 1, true]));
  assert.equal(await page.locator('tr[data-total] td').last().innerText(), '50');
  await button('原始文本').click();
  assert.match(await page.locator('dialog pre').innerText(), /"甲,组",2,20/);
  await button('表格').click();
  await page.setViewportSize({ width: 920, height: 720 });
  await page.evaluate('document.documentElement.style.colorScheme="light"');
  await snap('work-table-wide');
  assert.deepEqual(errors, []);
});
