import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { extractOfficeText } from '../src/desktop/office-text';

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content);
  return zipSync(entries);
}

function rels(items: { id: string; target: string }[]): string {
  return (
    `<Relationships xmlns="${REL_NS}">` +
    items
      .map(
        (item) =>
          `<Relationship Id="${item.id}" Type="${OFFICE_REL}/worksheet" Target="${item.target}"/>`,
      )
      .join('') +
    '</Relationships>'
  );
}

function workbook(sheets: string): string {
  return `<workbook xmlns:r="${OFFICE_REL}"><sheets>${sheets}</sheets></workbook>`;
}

test('XLSX sheet order and names follow workbook.xml, hidden sheets are marked, formulas keep state', () => {
  const bytes = zip({
    'xl/workbook.xml': workbook(
      '<sheet name="隐藏明细" sheetId="2" state="hidden" r:id="rId2"/>' +
        '<sheet name="参数" sheetId="3" state="veryHidden" r:id="rId3"/>' +
        '<sheet name="汇总" sheetId="1" r:id="rId1"/>',
    ),
    'xl/_rels/workbook.xml.rels': rels([
      { id: 'rId1', target: 'worksheets/sheet1.xml' },
      { id: 'rId2', target: '/xl/worksheets/sheet2.xml' },
      { id: 'rId3', target: 'xl/worksheets/sheet3.xml' },
    ]),
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>合计</t></is></c>' +
      '<c r="B1"><f>SUM(B2:B3)</f></c>' +
      '</row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1"><f>SUM(B1:B2)</f><v>1200</v></c>' +
      '<c r="B1" t="inlineStr"><is><t>隐藏值</t></is></c>' +
      '</row></sheetData></worksheet>',
    'xl/worksheets/sheet3.xml':
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1"><f>1+1</f><v>2</v></c>' +
      '</row></sheetData></worksheet>',
    'xl/worksheets/sheet4.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>孤立工作表</t></is></c></row></sheetData></worksheet>',
  });
  const { text, label } = extractOfficeText('.xlsx', bytes);
  assert.equal(label, 'Excel 文本 · 3 个工作表');
  const hiddenAt = text.indexOf('--- 工作表:隐藏明细(隐藏) ---');
  const veryHiddenAt = text.indexOf('--- 工作表:参数(隐藏) ---');
  const visibleAt = text.indexOf('--- 工作表:汇总 ---');
  assert.ok(hiddenAt >= 0, text);
  assert.ok(veryHiddenAt > hiddenAt, text);
  assert.ok(visibleAt > veryHiddenAt, text);
  const hiddenBody = text.slice(hiddenAt, veryHiddenAt);
  assert.ok(hiddenBody.includes('1200\t隐藏值'), hiddenBody);
  assert.ok(hiddenBody.includes('=SUM(B1:B2)') === false, hiddenBody);
  const visibleBody = text.slice(visibleAt);
  assert.ok(visibleBody.includes('合计\t=SUM(B2:B3)(无缓存结果)'), visibleBody);
  const veryHiddenBody = text.slice(veryHiddenAt, visibleAt);
  assert.ok(veryHiddenBody.includes('2'), veryHiddenBody);
  assert.ok(!text.includes('孤立工作表'), 'unreferenced worksheet must not be shown');
});

test('XLSX worksheet fallback order is numeric when workbook relationships are absent', () => {
  const bytes = zip({
    'xl/workbook.xml': workbook('<sheet name="无关系" sheetId="1"/>'),
    'xl/worksheets/sheet10.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>第十</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>第二</t></is></c></row></sheetData></worksheet>',
  });
  const { text, label } = extractOfficeText('.xlsx', bytes);
  assert.equal(label, 'Excel 文本 · 2 个工作表');
  const secondAt = text.indexOf('--- 工作表:sheet2.xml ---');
  const tenthAt = text.indexOf('--- 工作表:sheet10.xml ---');
  assert.ok(secondAt >= 0 && tenthAt > secondAt, text);
});
