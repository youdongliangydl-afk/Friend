import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { officeRows } from '../src/pi/delivery-office';
import { MAX_DOCUMENT_PREVIEW_BYTES } from '../src/pi/document-preview';
import { PDF_VERIFICATION_MAX_PAGES } from '../src/pi/verification-receipt';

const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));

function pdf(pages: (string[] | string)[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + pages.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const lines of pages) {
    const stream = typeof lines === 'string' ? lines : lines.map((line, i) => 'BT /F1 11 Tf 20 ' + (300 - i * 20) + ' Td (' + line + ') Tj ET').join('\n');
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    );
  }
  let out = '%PDF-1.4\n';
  const entries = objects.map((object, i) => {
    const offset = String(out.length).padStart(10, '0');
    out += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset + ' 00000 n \n';
  });
  const start = out.length;
  out += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + entries.join('');
  return Buffer.from(out + 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
}

function excel(rows: string, overrides: Record<string, string> = {}) {
  const parts = {
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="A &amp; B" r:id="r2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r2" Target="/xl/worksheets/sheet7.xml"/></Relationships>',
    'xl/worksheets/sheet7.xml': '<worksheet><sheetData>' + rows + '</sheetData></worksheet>',
    ...overrides,
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, strToU8(value)]))));
}

test('archived PDF returns full page-local lines beyond receipt excerpts and never reads the file at path', async () => {
  const lines = ['Archived value 4'.repeat(3), 'Item 125'.repeat(5), 'Another label'.repeat(4), 'Final line 334'];
  const bytes = pdf([['Begin'], ['Second'], lines, ['End']]);
  const copy = Buffer.from(bytes);
  const result = await officeRows(fixture('pdf-two-page.pdf'), bytes);
  assert.equal(result.complete, true, result.reason);
  assert.equal(result.pageCount, 4);
  assert.deepEqual(result.rows.filter(row => row.page === 3), lines.map((text, i) => ({
    page: 3, row: i + 1, cells: [text],
  })));
  assert.deepEqual(bytes, copy);
});

test('empty PDF pages keep their page number and never create evidence text', async () => {
  const result = await officeRows('version.PDF', pdf([['Before'], [], ['After']]));
  assert.equal(result.pageCount, 3);
  assert.equal(result.complete, false);
  assert.match(result.reason!, /第 2 页.*空白页/u);
  assert.deepEqual(result.rows, [
    { page: 1, row: 1, cells: ['Before'] },
    { page: 2, row: 1, cells: [''] },
    { page: 3, row: 1, cells: ['After'] },
  ]);
});

test('an image-only PDF reports possible scanned content without OCR or invented text', async () => {
  const image = 'q 500 0 0 360 20 20 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID 537399> EI Q';
  const result = await officeRows('image.pdf', pdf([image]));
  assert.equal(result.pageCount, 1);
  assert.equal(result.complete, false);
  assert.match(result.reason!, /第 1 页.*扫描件.*未进行 OCR/u);
  assert.deepEqual(result.rows, [{ page: 1, row: 1, cells: [''] }]);
});

test('PDF extraction keeps the verification page limit and reports the real count', async () => {
  const count = PDF_VERIFICATION_MAX_PAGES + 1;
  const result = await officeRows('report.pdf', pdf(Array.from({ length: count }, () => ['Body'])));
  assert.equal(result.pageCount, count);
  assert.equal(result.rows.length, count - 1);
  assert.equal(result.complete, false);
  assert.match(result.reason!, /未读取/u);
});

test('Excel preserves physical coordinates, missing columns, rich text, embedded separators and sheet order', async () => {
  const rows = '<row r="2"><c r="C2" t="s"><v>1</v></c><c r="A2" t="inlineStr"><is><t>姓名</t></is></c></row>' +
    '<row r="3"/><row r="7"><c r="B7" t="inlineStr"><is><t>甲&#9;乙&#10;--- 工作表：伪标题 ---</t></is></c></row>' +
    '<row r="21"><c r="C21"><v>0</v></c></row>';
  const bytes = excel(rows, {
    'xl/sharedStrings.xml': '<sst><si/><si><r><t>金</t></r><r><t>额</t></r></si></sst>',
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="归档　甲" r:id="r2"/><sheet name="B &amp; C" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="r2" Target="/xl/worksheets/sheet7.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="30"><c r="A30" t="b"><v>1</v></c></row></sheetData></worksheet>',
  });
  assert.deepEqual(await officeRows(fixture('office-sample.xlsx'), bytes), {
    complete: true,
    rows: [
      { sheet: '归档　甲', row: 2, cells: ['姓名', '', '金额'] },
      { sheet: '归档　甲', row: 7, cells: ['', '甲\t乙\n--- 工作表：伪标题 ---', ''] },
      { sheet: '归档　甲', row: 21, cells: ['', '', '0'] },
      { sheet: 'B & C', row: 30, cells: ['TRUE'] },
    ],
  });
});

test('cached formula zero, missing cache, shared formulas and errors are only previews', async () => {
  const cached = await officeRows('report.xlsx', readFileSync(fixture('office-shared-strings.xlsx')));
  assert.equal(cached.complete, false);
  assert.match(cached.reason!, /缓存.*未重新计算/u);
  assert.equal(cached.rows.at(-1)?.cells[0], '0');
  const missing = await officeRows('report.xlsx', excel(
    '<row r="7"><c r="A7"><f>SUM(A2:A6)</f><v/></c><c r="B7"><f t="shared" si="1"/></c></row>'));
  assert.equal(missing.complete, false);
  assert.match(missing.reason!, /无缓存/u);
  assert.match(missing.rows[0].cells[0], /SUM.*无缓存/u);
  assert.match(missing.rows[0].cells[1], /共享公式.*无缓存/u);
  const error = await officeRows('report.xlsx', excel('<row r="1"><c r="A1" t="e"><v>#REF!</v></c></row>'));
  assert.equal(error.complete, false);
});

test('missing or ambiguous worksheet data cannot establish complete extraction', async () => {
  const valid = '<row r="1"><c r="A1"><v>20</v></c></row>';
  for (const bytes of [
    excel(valid, { 'xl/_rels/workbook.xml.rels': '<Relationships/>' }),
    excel(valid, { 'xl/worksheets/sheet7.xml': '<worksheet><sheetData>' + valid }),
    excel(valid, { 'xl/worksheets/sheet7.xml': '<worksheet><sheetData></sheetData>' + valid + '</worksheet>' }),
    excel(valid, { 'xl/workbook.xml': '<workbook><sheets><sheet name="A" r:id="r2"/><sheet name="B" r:id="r1"/></sheets></workbook>' }),
    excel(valid.replace('r="1"', 'r="1" hidden="1"')),
    excel(valid.replace('A1', 'A2')),
    excel(valid + valid),
    excel(valid.replace('</row>', '<c r="A1"><v>21</v></c></row>')),
    excel(valid.replace('<v>20</v>', '<v>20</v><v>21</v>')),
    excel(valid.replace('r="A1"', 'r="A1" t="s"')),
    excel(valid.replace('A1', 'XFD1')),
    excel(valid.replace('A1', 'XFE1')),
  ]) {
    const result = await officeRows('ambiguous.xlsx', bytes);
    assert.equal(result.complete, false, JSON.stringify(result));
    assert.ok(result.reason);
  }
});

test('overlong fields, oversized documents and more than 4096 records are explicitly limited', async () => {
  const tooMany = excel(Array.from({ length: 4097 }, (_, i) =>
    '<row r="' + (i + 1) + '"><c r="B' + (i + 1) + '"><v>7</v></c></row>').join(''));
  const result = await officeRows('many.xlsx', tooMany);
  assert.equal(result.complete, false);
  assert.equal(result.rows.length, 4096);
  assert.match(result.reason!, /上限/u);
  for (const bytes of [
    Buffer.alloc(MAX_DOCUMENT_PREVIEW_BYTES + 1),
    excel('<row r="1"><c r="A1" t="inlineStr"><is><t>' + '甲'.repeat(8193) + '</t></is></c></row>'),
  ]) {
    const limited = await officeRows('many.xlsx', bytes);
    assert.equal(limited.complete, false);
    assert.equal(limited.rows.length, 0);
    assert.match(limited.reason!, /上限/u);
  }
});

test('shared text expansion stops before the document character budget', async () => {
  const repeated = excel(Array.from({ length: 32 }, (_, i) =>
    '<row r="' + (i + 1) + '"><c r="A' + (i + 1) + '" t="s"><v>0</v></c></row>').join(''), {
    'xl/sharedStrings.xml': '<sst><si><t>' + 'a'.repeat(8000) + '</t></si></sst>',
  });
  const result = await officeRows('many.xlsx', repeated);
  assert.equal(result.complete, false);
  assert.equal(result.rows.length, 24);
  assert.match(result.reason!, /上限/u);
});

test('Word and PowerPoint show text without inventing original page coordinates', async () => {
  for (const [file, marker] of [['office-sample.docx', '会议记录'], ['office-sample.pptx', '演讲者备注']]) {
    const result = await officeRows(file, readFileSync(fixture(file)));
    assert.equal(result.complete, false);
    assert.ok(result.rows.some(row => row.cells.join('').includes(marker)));
    assert.ok(result.rows.every((row, index) => row.page === undefined && row.row === index + 1));
    assert.match(result.reason!, /文本行/u);
  }
});

test('damaged bytes and unknown extensions never fall back to a same-named valid file', async () => {
  for (const file of ['office-sample.docx', 'office-sample.pptx', 'office-sample.xlsx', 'pdf-two-page.pdf', 'anything.exe']) {
    const result = await officeRows(fixture(file), Buffer.from('invalid'));
    assert.equal(result.complete, false);
    assert.deepEqual(result.rows, []);
    assert.ok(result.reason && !result.reason.includes(fixture(file)));
  }
});
