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

function xlsxZip(
  sheet: string,
  options: { styles?: string; date1904?: boolean; sheetName?: string } = {},
): Uint8Array {
  const files: Record<string, string> = {
    'xl/workbook.xml':
      `<workbook xmlns:r="${OFFICE_REL}">` +
      (options.date1904 ? '<workbookPr date1904="1"/>' : '') +
      `<sheets><sheet name="${options.sheetName ?? '概览'}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': sheet,
  };
  if (options.styles) files['xl/styles.xml'] = options.styles;
  return zip(files);
}

test('XLSX keeps real column offsets for merged and sparse cells', () => {
  const sheet =
    '<worksheet><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>合并</t></is></c>' +
    '<c r="J1" t="inlineStr"><is><t>稀疏</t></is></c></row>' +
    '<row r="2"><c r="C2" t="inlineStr"><is><t>甲</t></is></c>' +
    '<c r="H2" t="inlineStr"><is><t>乙</t></is></c></row>' +
    '</sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>';
  const { text } = extractOfficeText('.xlsx', xlsxZip(sheet));
  const row1 = text.split('\n').find((line) => line.includes('合并'));
  const row2 = text.split('\n').find((line) => line.includes('甲'));
  assert.ok(row1);
  assert.ok(row2);
  // A1 -> J1 spans ten columns, so the sparse value stays at index 9.
  assert.deepEqual(row1.split('\t'), ['合并', '', '', '', '', '', '', '', '', '稀疏']);
  // Leading C2 and H2 offsets are preserved instead of collapsing merged/gap columns.
  assert.deepEqual(row2.split('\t'), ['', '', '甲', '', '', '', '', '乙']);
});

test('XLSX separates cached formula results, uncached formulas and explicit date formats', () => {
  const styles =
    '<styleSheet>' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts>' +
    '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>' +
    '</styleSheet>';
  const sheet =
    '<worksheet><sheetData>' +
    '<row r="1">' +
    '<c r="A1"><f>SUM(B1:C1)</f><v>1200</v></c>' +
    '<c r="B1"><f>SUM(D1:E1)</f></c>' +
    '<c r="C1"><f>AVERAGE(A1)</f><v></v></c>' +
    '</row>' +
    '<row r="2">' +
    '<c r="A2" s="1"><v>45000</v></c>' +
    '<c r="B2" s="2"><v>45000.5</v></c>' +
    '<c r="C2" s="1"><v>45000</v></c>' +
    '</row>' +
    '</sheetData></worksheet>';
  const { text } = extractOfficeText('.xlsx', xlsxZip(sheet, { styles }));
  const row1 = text.split('\n').find((line) => line.startsWith('1200'));
  assert.ok(row1);
  assert.deepEqual(row1.split('\t'), ['1200', '=SUM(D1:E1)(无缓存结果)', '=AVERAGE(A1)(无缓存结果)']);
  const row2 = text.split('\n').find((line) => line.includes('2023-03-15'));
  assert.ok(row2);
  assert.deepEqual(row2.split('\t'), ['2023-03-15', '2023-03-15 12:00:00', '2023-03-15']);

  const date1904 = extractOfficeText(
    '.xlsx',
    xlsxZip('<worksheet><sheetData><row r="1"><c r="A1" s="0"><v>0</v></c></row></sheetData></worksheet>', {
      styles: '<styleSheet><cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>',
      date1904: true,
    }),
  );
  assert.ok(date1904.text.includes('1904-01-01'));
});

test('DOCX preserves paragraph/table order and extracts headers, footers and footnotes', () => {
  const document =
    '<w:document xmlns:w="urn:w"><w:body>' +
    '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>' +
    '<w:tbl>' +
    '<w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc>' +
    '<w:tc><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>丙</w:t></w:r></w:p></w:tc>' +
    '<w:tc><w:p><w:r><w:t>丁</w:t></w:r></w:p></w:tc></w:tr>' +
    '</w:tbl>' +
    '<w:p><w:r><w:t>第二段</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
    '</w:body></w:document>';
  const bytes = zip({
    'word/document.xml': document,
    'word/_rels/document.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/header" Target="header1.xml"/>` +
      `<Relationship Id="rId2" Type="${OFFICE_REL}/footer" Target="footer1.xml"/>` +
      `<Relationship Id="rId3" Type="${OFFICE_REL}/footnotes" Target="footnotes.xml"/>` +
      '</Relationships>',
    'word/header1.xml': '<w:hdr xmlns:w="urn:w"><w:p><w:r><w:t>页眉内容</w:t></w:r></w:p></w:hdr>',
    'word/footer1.xml': '<w:ftr xmlns:w="urn:w"><w:p><w:r><w:t>页脚内容</w:t></w:r></w:p></w:ftr>',
    'word/footnotes.xml':
      '<w:footnotes xmlns:w="urn:w">' +
      '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
      '<w:footnote w:id="1"><w:p><w:r><w:t>脚注内容</w:t></w:r></w:p></w:footnote>' +
      '</w:footnotes>',
  });
  const { text, label } = extractOfficeText('.docx', bytes);
  const markers = ['页眉内容', '第一段', '甲', '乙', '丙', '丁', '第二段', '页脚内容', '脚注内容'];
  const positions = markers.map((marker) => text.indexOf(marker));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
    'Word content should follow header, body, table row, footer and footnote order',
  );
  assert.ok(text.includes('甲\t乙\n丙\t丁'));
  assert.ok(text.includes('--- 页眉 ---'));
  assert.ok(text.includes('--- 页脚 ---'));
  assert.ok(text.includes('--- 脚注 ---'));
  assert.ok(!text.includes('separator'));
  assert.equal(label, 'Word 文本 · 6 段 · 1 个表格');
});

test('PPTX renders tables separately from slide text and speaker notes', () => {
  const slide =
    '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>' +
    '<p:sp><p:txBody><a:p><a:r><a:t>正文甲</a:t></a:r></a:p></p:txBody></p:sp>' +
    '<a:tbl><a:tblGrid><a:gridCol/></a:tblGrid>' +
    '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>表头一</a:t></a:r></a:p></a:txBody></a:tc>' +
    '<a:tc><a:txBody><a:p><a:r><a:t>表头二</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>数值</a:t></a:r></a:p>' +
    '<a:p><a:r><a:t>一</a:t></a:r></a:p></a:txBody></a:tc>' +
    '<a:tc><a:txBody><a:p><a:r><a:t>数值二</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    '</a:tbl>' +
    '<p:sp><p:txBody><a:p><a:r><a:t>正文乙</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:sld>';
  const bytes = zip({
    'ppt/presentation.xml':
      '<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst>' +
      '<p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    'ppt/notesSlides/notesSlide1.xml':
      '<p:notes xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>演讲者备注</a:t></a:r></a:p></p:notes>',
  });
  const { text } = extractOfficeText('.pptx', bytes);
  const markers = [
    '正文甲',
    '--- 表格 ---',
    '表头一\t表头二',
    '数值 一\t数值二',
    '正文乙',
    '--- 第 1 页备注 ---',
    '演讲者备注',
  ];
  const positions = markers.map((marker) => text.indexOf(marker));
  assert.ok(
    positions.every((position) => position >= 0),
    text,
  );
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
    'Table rows must stay inside slide body while notes remain a separate section',
  );
});
