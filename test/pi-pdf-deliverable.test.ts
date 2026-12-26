import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inspectPdfDelivery, previewPdfDelivery } from '../src/pi/delivery-pdf';
import type { Message } from '../src/pi/shared';
import { createPiTools, type PiToolsOptions } from '../src/pi/tools';
import { parseVerification, PDF_VERIFICATION_MAX_PAGES } from '../src/pi/verification-receipt';

type Page = { body?: string; footer?: string; footerY?: number; drawing?: string; broken?: boolean };

const standardFonts = ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];

function pdf(pages: readonly Page[], kids?: string, fonts = standardFonts): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    ...fonts,
  ];
  const references = pages.map(({ body, footer, footerY = 15, drawing, broken }) => {
    const number = objects.length + 1;
    objects.push(broken
      ? '42'
      : '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] ' +
        '/Resources << /Font << /F1 3 0 R >> >> /Contents ' + (number + 1) + ' 0 R >>');
    const stream = [
      drawing ?? '',
      body ? 'BT /F1 12 Tf 20 250 Td ' + body + ' ET' : '',
      footer ? 'BT /F1 12 Tf 20 ' + footerY + ' Td (' + footer + ') Tj ET' : '',
    ].join('\n');
    objects.push('<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream');
    return number + ' 0 R';
  });
  objects[1] = '<< /Type /Pages /Kids [' + (kids ?? references.join(' ')) + '] /Count ' + pages.length + ' >>';
  let contents = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(contents);
    contents += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = Buffer.byteLength(contents);
  contents += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(contents);
}

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'friend-pdf-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function verify(
  workspace: string,
  input: Record<string, unknown>,
  options: Partial<PiToolsOptions> = {},
  signal = new AbortController().signal,
) {
  const tool = createPiTools({ workspace, ...options }).find(({ name }) => name === 'verify_deliverable');
  assert.ok(tool);
  const result = await tool.execute(
    'verify-pdf', input, signal, undefined, {} as Parameters<typeof tool.execute>[4],
  );
  const block = result.content.find(({ type }) => type === 'text');
  assert.ok(block?.type === 'text');
  const message: Message = {
    id: 'verify-receipt', at: 1, tool: 'verify_deliverable', role: 'tool',
    text: block.text, ...(result.isError && { error: true }),
  };
  const receipt = parseVerification(message);
  return { result, message, receipt, content: receipt?.checks.find(({ name }) => name === 'content') };
}

test('a standard Courier footer is measured even when font metrics are NaN, with clipping still rejected',async t=>{
  const root=workspace(t);
  const type1=['<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'];
  for(const y of [10,45,1,210]){
    const path='mono-'+y+'.pdf';
    writeFileSync(join(root,path),pdf([{body:'(Page 1 of 1) Tj',footer:'Page 1 of 1',footerY:y}],undefined,type1));
    const {receipt,content}=await verify(root,{path,pdf:{footers:[{page:1,text:'Page 1 of 1'}]}});
    const visible=y===10 || y===45;
    assert.equal(receipt?.verified,visible,'footer y='+y);
    assert.deepEqual(content?.pdf?.footerPages,visible?[1]:[]);
    if(!visible) assert.match(content?.error??'',/页脚/);
  }
});

test('text and a valid footer cannot establish readability when columns repeatedly share one position', async t=>{
  const root=workspace(t);
  const row=(y:number,second:string,left=35)=>
    'BT /F1 11 Tf 35 '+y+' Td (Sample) Tj ET BT /F1 11 Tf '+left+' '+y+' Td ('+second+') Tj ET';
  for(const [file,drawing,collision] of [
    ['stack',row(300,'12')+' '+row(274,'14'),true],
    ['table',row(300,'12',98)+' '+row(274,'14',98),false],
    ['overprint',row(300,'Sample')+' '+row(274,'Sample'),false],
    ['single',row(300,'12')+' '+row(274,'14',98),false],
  ] as const) {
    const path=file+'.pdf';
    writeFileSync(join(root,path),pdf([{drawing,footer:'Page 1'}]));
    const {receipt,content,message}=await verify(root,{path,pdf:{footers:[{page:1,text:'Page 1'}]}});
    assert.equal(receipt?.verified,!collision,message.text);
    assert.deepEqual(content?.pdf?.footerPages,[1]);
    if(collision){
      assert.equal(content?.status,'unverified');
      assert.match(message.text,/起点重合/);
    }
  }
});

test('verify_deliverable checks PDF fingerprints, text beyond the preview and cropped footer positions', async (t) => {
  const root = workspace(t);
  const line = '(' + 'Short preview '.repeat(5) + ') Tj 0 -16 Td ';
  const bytes = pdf([
    { body: '(Opening page) Tj' },
    { body: line.repeat(3) + '(Needle after preview) Tj', footer: 'Statement 2' },
  ]);
  writeFileSync(join(root, 'report.PDF'), bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const { result, receipt, content, message } = await verify(root, {
    path: 'report.PDF', expectedSize: bytes.length, expectedSha256: sha,
    requiredText: ['Opening page', 'Needle after preview'],
    pdf: { pageCount: 2, footers: [{ page: 2, text: 'Statement 2' }] },
  });
  assert.equal(result.isError, false, message.text);
  assert.equal(receipt?.format, 'pdf');
  assert.equal(receipt?.sha256, sha);
  assert.equal(receipt?.verified, true);
  assert.match(content?.detail ?? '', /视觉呈现需另行验收/);
  assert.equal(content?.pdf?.pageCount, 2);
  assert.equal(content?.pdf?.pagesOmitted, 0);
  assert.deepEqual(content?.pdf?.footerPages, [2]);
  assert.deepEqual(content?.pdf?.pages[0], {
    page: 1, status: 'text', text: 'Opening page', textTruncated: false,
  });
  assert.equal(content?.pdf?.pages[1].textTruncated, true);
  assert.doesNotMatch(content?.pdf?.pages[1].text ?? '', /Needle after preview/);
});

test('verify_deliverable extracts Chinese text from a predefined Adobe CMap', async (t) => {
  const root = workspace(t);
  const fonts = [
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light ' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>',
  ];
  writeFileSync(join(root, '中文.pdf'), pdf([{ body: '<4e2d658762a58868> Tj' }], undefined, fonts));
  const { receipt, content, message } = await verify(root, { path: '中文.pdf', requiredText: '中文报表' });
  assert.equal(receipt?.verified, true, message.text);
  assert.equal(content?.pdf?.pages[0].text, '中文报表');
});

test('verify_deliverable reports partial PDFs, text spanning page boundaries and invalid footer expectations', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'report.pdf'), pdf([
    { body: '(First ending) Tj' },
    { body: '(Second beginning Footer 2) Tj', footer: 'Footer 2', footerY: 1 },
  ]));
  const { result, receipt, content } = await verify(root, {
    path: 'report.pdf', requiredText: ['ending Second'],
    pdf: { pageCount: 3, footers: [{ page: 2, text: 'Footer 2' }, { page: 3 }] },
  });
  assert.equal(result.isError, true);
  assert.equal(receipt?.verified, false);
  assert.equal(content?.pdf?.pageCount, 2);
  assert.deepEqual(content?.pdf?.footerPages, []);
  assert.match(content?.error ?? '', /应为 3 页.*第 3 页.*第 2 页.*页脚/u);
  assert.deepEqual(receipt?.checks.find(({ name }) => name === 'requiredText')?.missing, ['ending Second']);
});

test('a PDF page without readable text remains unverified and cannot pass independent inspection', async (t) => {
  const root = workspace(t);
  const bytes = pdf([{ body: '(Page with text) Tj' }, {}]);
  writeFileSync(join(root, 'empty-page.pdf'), bytes);
  const { result, receipt, content } = await verify(root, {
    path: 'empty-page.pdf', pdf: { pageCount: 2 }, requiredText: ['Page with text', 'Second page'],
  });
  assert.equal(result.isError, true);
  assert.equal(receipt?.verified, false);
  assert.equal(content?.status, 'unverified');
  assert.deepEqual(content.pdf?.pages[1], { page: 2, status: 'no-text' });
  assert.equal(receipt.checks.find(({ name }) => name === 'requiredText')?.status, 'unverified');
  const inspected = await inspectPdfDelivery(bytes, { pageCount: 2 }, '交付双页报告');
  assert.equal(inspected.pageCount, 2);
  assert.match(inspected.failures.join(' '), /第 2 页无可抽取文本/u);
});

test('an unresolved body font cannot pass PDF checks using just the surviving header and footer', async (t) => {
  const root = workspace(t);
  const path = 'partial.pdf';
  const first = { body: '(Opening) Tj' };
  const second = { body: '(Report) Tj /F2 10 Tf 0 -20 Td (Missing body) Tj', footer: 'Page 2' };
  const bytes = pdf([first, second]);
  const expected = { pageCount: 2, footers: [{ page: 2, text: 'Page 2' }] };
  writeFileSync(join(root, path), bytes);
  const bad = await verify(root, { path, pdf: expected, requiredText: 'Report' });
  assert.equal(bad.receipt?.verified, false);
  assert.equal(bad.content?.pdf?.pages[0].status, 'text');
  assert.equal(bad.content?.pdf?.pages[1].status, 'failed');
  assert.match(bad.content?.error ?? '', /第 2 页.*字体/u);
  assert.match((await inspectPdfDelivery(bytes, expected, '')).failures.join(' '), /第 2 页.*字体/u);
  writeFileSync(join(root, path), pdf([first, { ...second, body: second.body.replace('/F2', '/F1') }]));
  const fixed = await verify(root, { path, pdf: expected, requiredText: 'Missing body' });
  assert.equal(fixed.receipt?.verified, true, fixed.message.text);
});

test('a text-only PDF page must paint text, including across graphics-state changes', async (t) => {
  const root = workspace(t);
  const path = 'hidden.pdf';
  for (const mode of [3, 7]) {
    const bytes = pdf([{ body: mode + ' Tr (Extractable) Tj' }]);
    writeFileSync(join(root, path), bytes);
    const hidden = await verify(root, { path, requiredText: 'Extractable' });
    assert.equal(hidden.receipt?.verified, false);
    assert.match(hidden.content?.error ?? '', /第 1 页.*不可见/u);
    assert.match((await inspectPdfDelivery(bytes, undefined, '')).failures.join(' '), /第 1 页.*不可见/u);
    assert.equal((await previewPdfDelivery(bytes)).pages[0].text, 'Extractable');
  }
  const restored = { drawing: 'q BT /F1 10 Tf 3 Tr 20 300 Td (Hidden) Tj ET Q', body: '(Visible) Tj' };
  writeFileSync(join(root, path), pdf([restored]));
  const valid = await verify(root, { path, requiredText: 'Visible' });
  assert.equal(valid.receipt?.verified, true, valid.message.text);
});

test('an image with an invisible search layer is not mistaken for a text-only page', async (t) => {
  const root = workspace(t);
  const path = 'searchable.pdf';
  const image = 'q 200 0 0 200 20 100 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID 6688aa> EI Q';
  writeFileSync(join(root, path), pdf([{ drawing: image, body: '3 Tr (Search layer) Tj' }]));
  const valid = await verify(root, { path, requiredText: 'Search layer' });
  assert.equal(valid.receipt?.verified, true, valid.message.text);
  assert.match(valid.content?.detail ?? '', /视觉呈现需另行验收/);
});

test('verify_deliverable rejects malformed PDF tails, broken middle page references and repeated page references', async (t) => {
  const root = workspace(t);
  const valid = pdf([{ body: '(Readable) Tj' }]);
  const cases = [
    valid.subarray(0, valid.length - 7),
    Buffer.from(valid.toString().replace(/startxref\n\d+/u, 'startxref\n1')),
    Buffer.from(valid.toString().replace('/Count 1', '/Count 2')),
    pdf([{ body: '(First) Tj' }, { broken: true }, { body: '(Last) Tj' }]),
    pdf([{ body: '(First) Tj' }, { body: '(Second) Tj' }], '4 0 R 4 0 R'),
  ];
  for (const [index, bytes] of cases.entries()) {
    const path = 'malformed-' + index + '.pdf';
    writeFileSync(join(root, path), bytes);
    const { result, receipt, content } = await verify(root, { path });
    assert.equal(result.isError, true, path);
    assert.equal(receipt?.verified, false, path);
    assert.equal(content?.status, 'failed', path);
    assert.match(content.error ?? '', /文件尾|交叉引用|无法解析/u, path);
  }
});

test('a recoverable drawing error fails PDF verification even when text can be extracted', async (t) => {
  const root = workspace(t);
  const content = { body: '(Data on page two) Tj' };
  const first = { body: '(Title and date) Tj' };
  const path = 'drawing.pdf';
  const bytes = pdf([first, { ...content, drawing: 'q 25 50 200 re f Q' }]);
  writeFileSync(join(root, path), bytes);
  const bad = await verify(root, { path, requiredText: 'Data on page two', pdf: { pageCount: 2 } });
  assert.equal(bad.result.isError, true);
  assert.equal(bad.receipt?.verified, false);
  assert.equal(bad.content?.pdf?.pages[0].status, 'text');
  assert.equal(bad.content?.pdf?.pages[1].status, 'failed');
  assert.match(bad.content?.error ?? '', /第 2 页绘制指令 re 需要 4 个参数，实读 3 个/u);
  const independent = await inspectPdfDelivery(bytes, { pageCount: 2 }, '交付双页报告');
  assert.match(independent.failures.join(' '), /页绘制指令 re 需要 4 个参数/u);

  writeFileSync(join(root, path), pdf([first, { ...content, drawing: 'q 25 50 200 20 re f Q' }]));
  const fixed = await verify(root, { path, requiredText: 'Data on page two', pdf: { pageCount: 2 } });
  assert.equal(fixed.receipt?.verified, true, fixed.message.text);
});

test('cancelling PDF verification cannot return a successful receipt', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'cancel.pdf'), pdf([{ body: '(Readable text) Tj' }]));
  const abort = new AbortController();
  const result = verify(root, { path: 'cancel.pdf' }, {}, abort.signal);
  const timer = setTimeout(() => abort.abort(new Error('test cancelled')), 5);
  try {
    const cancelled = await result;
    assert.equal(cancelled.result.isError, true);
    assert.equal(cancelled.receipt, null);
    assert.match(cancelled.message.text, /test cancelled/u);
  } finally {
    clearTimeout(timer);
  }
});

test('verify_deliverable bounds page coverage and content previews while preserving verifiable evidence', async (t) => {
  const root = workspace(t);
  const pages = Array.from({ length: PDF_VERIFICATION_MAX_PAGES + 1 }, (_, index) => ({
    body: '(Page ' + (index + 1) + ') Tj',
  }));
  writeFileSync(join(root, 'long.pdf'), pdf(pages));
  const { result, receipt, content } = await verify(root, {
    path: 'long.pdf', requiredText: 'Page ' + (PDF_VERIFICATION_MAX_PAGES + 1),
  });
  assert.equal(result.isError, true);
  assert.equal(receipt?.verified, false);
  assert.equal(content?.status, 'unverified');
  assert.equal(content.pdf?.pages.length, PDF_VERIFICATION_MAX_PAGES);
  assert.equal(content.pdf?.pagesOmitted, 1);
  assert.equal(receipt.checks.find(({ name }) => name === 'requiredText')?.status, 'unverified');
});

test('PDF receipts reject forged evidence and the PDF options cannot bypass file assignment or format', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'report.pdf'), pdf([{ body: '(Visible text) Tj' }]));
  writeFileSync(join(root, 'report.txt'), 'Visible text');
  const { message, receipt } = await verify(root, { path: 'report.pdf' });
  assert.equal(receipt?.verified, true);
  const payload = JSON.parse(message.text);
  const check = payload.checks.find(({ name }: { name: string }) => name === 'content');
  check.pdf.pages[0] = { page: 1, status: 'no-text' };
  assert.equal(parseVerification({ ...message, text: JSON.stringify(payload) }), null);
  delete check.pdf;
  assert.equal(parseVerification({ ...message, text: JSON.stringify(payload) }), null);

  const denied = await verify(root, { path: 'report.pdf' }, { readFiles: ['report.txt'] });
  assert.equal(denied.result.isError, true);
  assert.doesNotMatch(denied.message.text, /Visible text/u);
  assert.equal((await verify(root, { path: 'report.txt', pdf: { pageCount: 1 } })).result.isError, true);
});
