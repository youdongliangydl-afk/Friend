import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { extractOfficeText } from '../src/desktop/office-text';

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const DRAW_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content);
  return zipSync(entries);
}

function xlsx(sheet: string, extra: Record<string, string> = {}, styles?: string): Uint8Array {
  return zip({
    'xl/workbook.xml':
      `<workbook xmlns:r="${OFFICE_REL}"><sheets>` +
      '<sheet name="概览" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
      '</Relationships>',
    'xl/worksheets/sheet1.xml': sheet,
    ...(styles ? { 'xl/styles.xml': styles } : {}),
    ...extra,
  });
}

function chartXml(options: { title?: string; series?: string } = {}): string {
  const title = options.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${options.title}</a:t></a:r></a:p></c:rich></c:tx></c:title>`
    : '';
  const series = options.series ?? '';
  return (
    `<c:chartSpace xmlns:c="${CHART_NS}" xmlns:a="${DRAW_NS}" xmlns:r="${OFFICE_REL}">` +
    `<c:chart>${title}<c:plotArea><c:barChart>${series}</c:barChart></c:plotArea>` +
    '<c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData>' +
    '</c:chart></c:chartSpace>'
  );
}

test('XLSX uncached formulas are marked and never treated as numbers or dates', () => {
  const styles =
    '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>';
  const sheet =
    '<worksheet><sheetData>' +
    '<row r="1">' +
    '<c r="A1"><f>SUM(B1:C1)</f><v>1200</v></c>' +
    '<c r="B1"><f>SUM(D1:E1)</f></c>' +
    '<c r="C1" s="1"><f>AVERAGE(A1)</f><v></v></c>' +
    '</row>' +
    '<row r="2"><c r="A2"><f t="shared" si="0"/></c><c r="B2" s="1"><f>1+1</f></c></row>' +
    '</sheetData></worksheet>';
  const { text } = extractOfficeText('.xlsx', xlsx(sheet, {}, styles));
  const row1 = text.split('\n').find((line) => line.startsWith('1200'));
  assert.ok(row1);
  assert.deepEqual(row1.split('\t'), ['1200', '=SUM(D1:E1)(无缓存结果)', '=AVERAGE(A1)(无缓存结果)']);
  const row2 = text.split('\n').find((line) => line.includes('共享公式'));
  assert.ok(row2);
  assert.deepEqual(row2.split('\t'), ['=(共享公式,无缓存结果)', '=1+1(无缓存结果)']);
});

test('XLSX chart title, series and cached values stay separate from sheet text', () => {
  const series =
    '<c:ser>' +
    '<c:tx><c:strRef><c:f>概览!$B$1</c:f><c:strCache><c:ptCount val="1"/>' +
    '<c:pt idx="0"><c:v>收入</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
    '<c:cat><c:strRef><c:f>概览!$A$2:$A$3</c:f><c:strCache><c:ptCount val="2"/>' +
    '<c:pt idx="0"><c:v>1月</c:v></c:pt><c:pt idx="1"><c:v>2月</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
    '<c:val><c:numRef><c:f>概览!$B$2:$B$3</c:f><c:numCache><c:ptCount val="2"/>' +
    '<c:pt idx="0"><c:v>1200</c:v></c:pt><c:pt idx="1"><c:v>1500</c:v></c:pt></c:numCache></c:numRef></c:val>' +
    '</c:ser>' +
    '<c:ser><c:tx><c:v>成本</c:v></c:tx>' +
    '<c:val><c:numRef><c:f>[外部工作簿.xlsx]Sheet1!$B$2</c:f></c:numRef></c:val></c:ser>';
  const sheet =
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>概览正文</t></is></c></row></sheetData></worksheet>';
  const { text } = extractOfficeText(
    '.xlsx',
    xlsx(sheet, { 'xl/charts/chart1.xml': chartXml({ title: '季度销售', series }) }),
  );
  const chartAt = text.indexOf('--- 图表 1:季度销售 ---');
  assert.ok(chartAt > text.indexOf('概览正文'), text);
  const chart = text.slice(chartAt);
  assert.ok(chart.includes('系列「收入」:1月=1200;2月=1500'), chart);
  assert.ok(chart.includes('系列「成本」:(无缓存数据)'), chart);
  assert.ok(chart.includes('不访问外部数据源'), chart);
  assert.ok(!chart.includes('外部工作簿'), 'external workbook references must not be read or shown');
});

test('DOCX charts use the chart title instead of axis titles and keep body text intact', () => {
  const series =
    '<c:ser>' +
    '<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>销量</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
    '<c:cat><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt>' +
    '<c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:cat>' +
    '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>10</c:v></c:pt>' +
    '<c:pt idx="1"><c:v>20</c:v></c:pt></c:numCache></c:numRef></c:val>' +
    '</c:ser>';
  const chart =
    `<c:chartSpace xmlns:c="${CHART_NS}" xmlns:a="${DRAW_NS}">` +
    '<c:chart><c:title><c:tx><c:v>趋势</c:v></c:tx></c:title>' +
    `<c:plotArea><c:lineChart>${series}</c:lineChart>` +
    '<c:catAx><c:title><c:tx><c:v>轴标题</c:v></c:tx></c:title></c:catAx>' +
    '</c:plotArea></c:chart></c:chartSpace>';
  const document =
    '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>正文段落</w:t></w:r></w:p></w:body></w:document>';
  const bytes = zip({
    'word/document.xml': document,
    'word/_rels/document.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/chart" Target="charts/chart1.xml"/>` +
      '</Relationships>',
    'word/charts/chart1.xml': chart,
  });
  const { text } = extractOfficeText('.docx', bytes);
  const chartAt = text.indexOf('--- 图表 1:趋势 ---');
  assert.ok(chartAt > text.indexOf('正文段落'), text);
  const chartText = text.slice(chartAt);
  assert.ok(chartText.includes('系列「销量」:1=10;2=20'), chartText);
  assert.ok(chartText.includes('不访问外部数据源'), chartText);
  assert.ok(!chartText.includes('轴标题'), chartText);
});

test('PPTX chart caches are extracted after slide text with an explicit limitation note', () => {
  const series =
    '<c:ser>' +
    '<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>访问量</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
    '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>直接</c:v></c:pt>' +
    '<c:pt idx="1"><c:v>自然</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
    '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>30</c:v></c:pt>' +
    '<c:pt idx="1"><c:v>70</c:v></c:pt></c:numCache></c:numRef></c:val>' +
    '</c:ser>';
  const bytes = zip({
    'ppt/presentation.xml':
      `<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst>` +
      '<p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/slide" Target="slides/slide1.xml"/>` +
      '</Relationships>',
    'ppt/slides/slide1.xml':
      '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>幻灯片正文</a:t></a:r></a:p></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/chart" Target="../charts/chart1.xml"/>` +
      '</Relationships>',
    'ppt/charts/chart1.xml': chartXml({ title: '渠道占比', series }),
  });
  const { text } = extractOfficeText('.pptx', bytes);
  const slideAt = text.indexOf('--- 第 1 页幻灯片 ---');
  const chartAt = text.indexOf('--- 图表 1:渠道占比 ---');
  assert.ok(slideAt >= 0 && chartAt > slideAt, text);
  assert.ok(text.slice(slideAt, chartAt).includes('幻灯片正文'));
  const chart = text.slice(chartAt);
  assert.ok(chart.includes('系列「访问量」:直接=30;自然=70'), chart);
  assert.ok(chart.includes('不访问外部数据源'), chart);
});
