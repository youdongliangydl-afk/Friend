import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { ComposerMaterials } from '../src/desktop/composer-materials';
import { extractOfficeText } from '../src/desktop/office-text';

function fixture(name: string) {
  return fileURLToPath(new URL('./fixtures/' + name, import.meta.url));
}

function setup(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), 'friend-office-material-'));
  const outside = mkdtempSync(join(tmpdir(), 'friend-office-files-'));
  const materials = new ComposerMaterials(directory);
  t.after(() => {
    materials.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  return { directory: outside, materials };
}

test('DOCX, XLSX and PPTX attachments become labelled text with structure', (t) => {
  const { materials } = setup(t);
  const [docx, xlsx, pptx] = materials.freeze([
    fixture('office-sample.docx'),
    fixture('office-sample.xlsx'),
    fixture('office-sample.pptx'),
  ]);
  assert.equal(docx.kind, 'text');
  assert.match(docx.summary, /^Word 文本 · 7 段 · 1 个表格 · \d[\d,]* 字符$/);
  assert.ok(docx.text.includes('Friend 办公文档'));
  assert.ok(docx.text.includes('会议记录'));
  assert.ok(docx.text.includes('交接\t小周'));
  assert.equal(xlsx.kind, 'text');
  assert.match(xlsx.summary, /^Excel 文本 · 2 个工作表 · \d[\d,]* 字符$/);
  assert.ok(xlsx.text.includes('工作表:概览'));
  assert.ok(xlsx.text.includes('设计\t1200'));
  assert.ok(xlsx.text.includes('工作表:明细'));
  assert.ok(xlsx.text.includes('交付清单\t2'));
  assert.equal(pptx.kind, 'text');
  assert.match(pptx.summary, /^PowerPoint 文本 · 2 张幻灯片 · \d[\d,]* 字符$/);
  assert.ok(pptx.text.includes('第 1 页幻灯片'));
  assert.ok(pptx.text.includes('季度回顾'));
  assert.ok(pptx.text.includes('第一页正文:进度 80%'));
  assert.ok(pptx.text.includes('第 1 页备注'));
  assert.ok(pptx.text.includes('演讲者备注'));
  assert.ok(pptx.text.includes('第 2 页幻灯片'));
  assert.ok(!docx.text.includes('word/document.xml'));
});

test('XLSX shared strings and numeric cells are decoded', (t) => {
  const { materials } = setup(t);
  const [item] = materials.freeze([fixture('office-shared-strings.xlsx')]);
  assert.equal(item.kind, 'text');
  assert.match(item.summary, /^Excel 文本 · 1 个工作表 · /);
  assert.ok(item.text.includes('共享字符串甲'));
  assert.ok(item.text.includes('共享字符串乙'));
  assert.ok(item.text.includes('共享字符串甲\t42'));
});

test('damaged Office archives and legacy formats are rejected without falling through to text', (t) => {
  const { directory, materials } = setup(t);
  const broken = join(directory, 'broken.docx');
  writeFileSync(broken, 'not a zip archive');
  assert.throws(() => materials.freeze([broken]), /broken\.docx 无法读取/);
  const legacy = join(directory, 'old.doc');
  writeFileSync(legacy, 'legacy binary');
  assert.throws(() => materials.freeze([legacy]), /旧版 Office 格式/);
});

test('large Office text is clipped to the inline material budget with a visible warning', (t) => {
  const { directory, materials } = setup(t);
  const file = join(directory, 'large.docx');
  const xml = `<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>${'字'.repeat(40_000)}</w:t></w:r></w:p></w:body></w:document>`;
  writeFileSync(file, zipSync({ 'word/document.xml': strToU8(xml) }));
  const [item] = materials.freeze([file]);
  assert.equal(item.kind, 'text');
  assert.ok(item.text.endsWith('…（Office 文本过长，后续内容已截断）'));
  assert.ok(item.summary.endsWith(' · 已截断'));
  assert.ok(item.warnings?.some((warning) => warning.includes('96 KiB')));
});


test('DOCX extraction ignores field instructions and deleted revisions', () => {
  const xml = `<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:instrText>PAGE INSTRUCTION</w:instrText></w:r><w:r><w:delText>DELETED</w:delText></w:r><w:r><w:t> world</w:t></w:r></w:p></w:body></w:document>`;
  const { text } = extractOfficeText('.docx', zipSync({ 'word/document.xml': strToU8(xml) }));
  assert.equal(text, 'Hello world');
});

test('XLSX malformed column references are rejected without materialising huge rows', () => {
  const workbook = `<workbook xmlns:r="urn:r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`;
  const rels = `<Relationships xmlns="urn:rel"><Relationship Id="rId1" Type="urn:worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sheet = `<worksheet><sheetData><row r="1"><c r="ZZZZ"><v>7</v></c></row></sheetData></worksheet>`;
  const bytes = zipSync({
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(rels),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  });
  assert.throws(() => extractOfficeText('.xlsx', bytes), /列引用无效/);
});

test('PPTX notes are matched through slide relationships, not slide filename numbers', () => {
  const rels = (target: string) =>
    `<Relationships xmlns="urn:rel"><Relationship Id="rId1" Type="urn:relationships/notesSlide" Target="${target}"/></Relationships>`;
  const slide = (text: string) =>
    `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const notes = (text: string) => `<p:notes xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:notes>`;
  const presentation = `<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`;
  const bytes = zipSync({
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="urn:rel"><Relationship Id="rId1" Type="urn:slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="urn:slide" Target="slides/slide2.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8(slide('SLIDE ONE')),
    'ppt/slides/slide2.xml': strToU8(slide('SLIDE TWO')),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(rels('../notesSlides/notesSlide2.xml')),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(rels('../notesSlides/notesSlide1.xml')),
    'ppt/notesSlides/notesSlide1.xml': strToU8(notes('NOTE FOR SLIDE TWO')),
    'ppt/notesSlides/notesSlide2.xml': strToU8(notes('NOTE FOR SLIDE ONE')),
  });
  const { text } = extractOfficeText('.pptx', bytes);
  const first = text.indexOf('SLIDE ONE');
  const second = text.indexOf('SLIDE TWO');
  assert.ok(first >= 0 && second > first);
  assert.ok(text.indexOf('NOTE FOR SLIDE ONE') > first && text.indexOf('NOTE FOR SLIDE ONE') < second);
  assert.ok(text.indexOf('NOTE FOR SLIDE TWO') > second);
});

test('an empty PPTX is rejected instead of reported as extracted text', () => {
  const presentation = `<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`;
  const bytes = zipSync({
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="urn:rel"><Relationship Id="rId1" Type="urn:slide" Target="slides/slide1.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8('<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p/></p:sld>'),
  });
  assert.throws(() => extractOfficeText('.pptx', bytes), /没有可提取的文本/);
});

test('stored OOXML entries over the per-entry limit are rejected with a clear reason', () => {
  const xml = `<w:document xmlns:w="urn:test"><w:body><w:p><w:t>${'x'.repeat(17 * 1024 * 1024)}</w:t></w:p></w:body></w:document>`;
  const bytes = zipSync({ 'word/document.xml': strToU8(xml) }, { level: 0 });
  assert.throws(() => extractOfficeText('.docx', bytes), /内容过大/);
});

test('malformed XLSX sheet attributes advance instead of looping forever', { timeout: 2000 }, () => {
  const broken = zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet = "x"></sheet></sheets></workbook>'),
  });
  assert.throws(() => extractOfficeText('.xlsx', broken), /没有可提取的工作表/);
});

test('XLSX text that looks like a sheet heading still counts as real content', { timeout: 2000 }, () => {
  const content = '--- 工作表：'.repeat(20_000);
  const workbook = `<workbook xmlns:r="urn:r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`;
  const rels = `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sheet = `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>${content}</t></is></c></row></sheetData></worksheet>`;
  const result = extractOfficeText('.xlsx', zipSync({
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(rels),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  }));
  assert.ok(result.text.includes(content.normalize('NFKC')));
});
