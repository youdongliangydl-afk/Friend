import assert from 'node:assert/strict';
import { after as afterAll, before as beforeAll, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { WorkspaceFiles } from '../src/tools/files';
import {
  DOCUMENT_PREVIEW_NOTICE,
  MAX_DOCUMENT_PREVIEW_BYTES,
  MAX_DOCUMENT_PREVIEW_CHARS,
  readWorkspaceDocument,
} from '../src/pi/document-preview';
import { documentPreviewKind } from '../src/pi/shared';

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function docxBytes(paragraphs: string[], table: string[][]): Uint8Array {
  const body =
    paragraphs.map((text) => `<w:p><w:r><w:t>${xml(text)}</w:t></w:r></w:p>`).join('') +
    (table.length
      ? `<w:tbl>${table
          .map(
            (row) =>
              `<w:tr>${row
                .map((cell) => `<w:tc><w:p><w:r><w:t>${xml(cell)}</w:t></w:r></w:p></w:tc>`)
                .join('')}</w:tr>`,
          )
          .join('')}</w:tbl>`
      : '');
  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body}</w:body></w:document>`;
  return zipSync({ 'word/document.xml': strToU8(document) });
}

function xlsxBytes(sheets: { name: string; rows: (string | number)[][] }[]): Uint8Array {
  const shared: string[] = [];
  const sharedIndex = (value: string) => {
    let index = shared.indexOf(value);
    if (index < 0) {
      shared.push(value);
      index = shared.length - 1;
    }
    return index;
  };
  const files: Record<string, Uint8Array> = {};
  const relations: string[] = [];
  const tags: string[] = [];
  sheets.forEach((sheet, sheetIndex) => {
    const id = sheetIndex + 1;
    relations.push(
      `<Relationship Id="rId${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${id}.xml"/>`,
    );
    tags.push(`<sheet name="${xml(sheet.name)}" sheetId="${id}" r:id="rId${id}"/>`);
    const rows = sheet.rows
      .map((row, rowIndex) => {
        const cells = row
          .map((cell, cellIndex) => {
            const ref = `${String.fromCharCode(65 + cellIndex)}${rowIndex + 1}`;
            if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
            return `<c r="${ref}" t="s"><v>${sharedIndex(cell)}</v></c>`;
          })
          .join('');
        return `<row r="${rowIndex + 1}">${cells}</row>`;
      })
      .join('');
    files[`xl/worksheets/sheet${id}.xml`] = strToU8(
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
    );
  });
  const workbook =
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${tags.join('')}</sheets></workbook>`;
  files['xl/workbook.xml'] = strToU8(workbook);
  files['xl/_rels/workbook.xml.rels'] = strToU8(
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relations.join('')}</Relationships>`,
  );
  if (shared.length) {
    files['xl/sharedStrings.xml'] = strToU8(
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared
        .map((value) => `<si><t>${xml(value)}</t></si>`)
        .join('')}</sst>`,
    );
  }
  return zipSync(files);
}

function pptxBytes(slides: { text: string; notes?: string }[]): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  const relations: string[] = [];
  const ids: string[] = [];
  slides.forEach((slide, slideIndex) => {
    const id = slideIndex + 1;
    relations.push(
      `<Relationship Id="rId${id + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${id}.xml"/>`,
    );
    ids.push(`<p:sldId id="${255 + id}" r:id="rId${id + 1}"/>`);
    const paragraphs = slide.text
      .split('\n')
      .filter(Boolean)
      .map((line) => `<a:p><a:r><a:t>${xml(line)}</a:t></a:r></a:p>`)
      .join('');
    files[`ppt/slides/slide${id}.xml`] = strToU8(
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>${paragraphs}</p:spTree></p:cSld></p:sld>`,
    );
    if (slide.notes) {
      files[`ppt/slides/_rels/slide${id}.xml.rels`] = strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" ` +
          `Target="../notesSlides/notesSlide${id}.xml"/></Relationships>`,
      );
      files[`ppt/notesSlides/notesSlide${id}.xml`] = strToU8(
        `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
          `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
          `<a:p><a:r><a:t>${xml(slide.notes)}</a:t></a:r></a:p></p:notes>`,
      );
    }
  });
  files['ppt/presentation.xml'] = strToU8(
    '<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>${ids.join('')}</p:sldIdLst></p:presentation>`,
  );
  files['ppt/_rels/presentation.xml.rels'] = strToU8(
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relations.join('')}</Relationships>`,
  );
  return zipSync(files);
}

function pdfBytes(pages: string[]): Buffer {
  const objects: string[] = [];
  const fontId = 3 + pages.length * 2;
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pages
    .map((_, index) => `${3 + index * 2} 0 R`)
    .join(' ')}] /Count ${pages.length} >>`;
  pages.forEach((text, index) => {
    const pageId = 3 + index * 2;
    const contentId = pageId + 1;
    const stream = `BT /F1 12 Tf 20 100 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contentId} 0 R ` +
      `/Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
    objects[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function resolvePdfjs(): string {
  const require = createRequire(import.meta.url);
  for (const spec of ['pdfjs-dist/legacy/build/pdf.mjs', 'pdfjs-dist']) {
    try {
      const resolved = require.resolve(spec);
      if (resolved.includes('/legacy/')) return resolved;
      const legacy = join(dirname(resolved), '../legacy/build/pdf.mjs');
      if (existsSync(legacy)) return legacy;
      return resolved;
    } catch {
      /* Try the next resolution shape. */
    }
  }
  throw new Error('测试环境缺少 pdfjs-dist');
}

let base = '';
let workspaceDir = '';
let outsideDocx = '';
let workerPath = '';
let previousWorker: string | undefined;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'friend-document-preview-'));
  workspaceDir = join(base, 'workspace');
  mkdirSync(join(workspaceDir, 'docs'), { recursive: true });
  outsideDocx = join(base, 'outside.docx');
  writeFileSync(outsideDocx, docxBytes(['外部文档'], []));
  workerPath = join(base, 'pdf-text-worker.mjs');
  writeFileSync(
    workerPath,
    `import { readFileSync } from 'node:fs';\n` +
      `import { getDocument } from ${JSON.stringify(pathToFileURL(resolvePdfjs()).href)};\n` +
      `let output;\n` +
      `try {\n` +
      `  const bytes = readFileSync(0);\n` +
      `  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, verbosity: 0 });\n` +
      `  const doc = await task.promise;\n` +
      `  const pages = [];\n` +
      `  for (let i = 1; i <= doc.numPages; i++) {\n` +
      `    const page = await doc.getPage(i);\n` +
      `    const content = await page.getTextContent();\n` +
      `    let text = '';\n` +
      `    for (const item of content.items) if ('str' in item) text += item.str + (item.hasEOL ? '\\n' : '');\n` +
      `    pages.push(text);\n` +
      `    page.cleanup();\n` +
      `  }\n` +
      `  output = { ok: true, pageCount: doc.numPages, pages };\n` +
      `  await task.destroy();\n` +
      `} catch (error) {\n` +
      `  output = { ok: false, code: error && error.name === 'PasswordException' ? 'password' : 'invalid' };\n` +
      `}\n` +
      `process.stdout.write(JSON.stringify(output));\n`,
  );
  previousWorker = process.env.FRIEND_PDF_TEXT_WORKER;
  process.env.FRIEND_PDF_TEXT_WORKER = workerPath;
});

afterAll(() => {
  if (previousWorker === undefined) delete process.env.FRIEND_PDF_TEXT_WORKER;
  else process.env.FRIEND_PDF_TEXT_WORKER = previousWorker;
  if (base) rmSync(base, { recursive: true, force: true });
});

describe('documentPreviewKind', () => {
  it('识别受支持的文档扩展名且不误判普通文件', () => {
    assert.equal(documentPreviewKind('report.PDF'), 'pdf');
    assert.equal(documentPreviewKind('docs/方案.docx'), 'docx');
    assert.equal(documentPreviewKind('sheet.xlsx'), 'xlsx');
    assert.equal(documentPreviewKind('slides.pptx'), 'pptx');
    assert.equal(documentPreviewKind('README.md'), undefined);
    assert.equal(documentPreviewKind('archive.pdf.zip'), undefined);
    assert.equal(documentPreviewKind('folder.pdf/'), undefined);
  });
});

describe('readWorkspaceDocument', () => {
  it('按段落与表格读取 DOCX 正文', () => {
    const bytes = docxBytes(
      ['Friend 办公文档正文'],
      [
        ['交接', '小周'],
        ['复核', '小林'],
      ],
    );
    writeFileSync(join(workspaceDir, 'docs', 'sample.docx'), bytes);
    const result = readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'docs/sample.docx');
    assert.equal(result.path, 'docs/sample.docx');
    assert.equal(result.name, 'sample.docx');
    assert.equal(result.kind, 'docx');
    assert.equal(result.label, 'Word');
    assert.equal(result.notice, DOCUMENT_PREVIEW_NOTICE);
    assert.equal(result.truncated, false);
    assert.equal(result.sections.length, 1);
    assert.deepEqual(result.sections[0].blocks[0], { kind: 'paragraph', text: 'Friend 办公文档正文' });
    const table = result.sections[0].blocks.find((block) => block.kind === 'table');
    assert.deepEqual(table, {
      kind: 'table',
      rows: [
        ['交接', '小周'],
        ['复核', '小林'],
      ],
    });
  });

  it('按工作表分段并以表格展示 XLSX 单元格', () => {
    const bytes = xlsxBytes([
      {
        name: '概览',
        rows: [
          ['项目', '数量'],
          ['设计', 1200],
        ],
      },
      { name: '明细', rows: [['共享字符串甲', 7]] },
    ]);
    writeFileSync(join(workspaceDir, 'sheet.xlsx'), bytes);
    const result = readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'sheet.xlsx');
    assert.equal(result.kind, 'xlsx');
    assert.equal(result.label, 'Excel');
    assert.deepEqual(
      result.sections.map((section) => section.title),
      ['工作表：概览', '工作表：明细'],
    );
    assert.deepEqual(result.sections[0].blocks, [
      {
        kind: 'table',
        rows: [
          ['项目', '数量'],
          ['设计', '1200'],
        ],
      },
    ]);
    assert.deepEqual(result.sections[1].blocks, [{ kind: 'table', rows: [['共享字符串甲', '7']] }]);
  });

  it('按幻灯片与备注分段读取 PPTX', () => {
    const bytes = pptxBytes([
      { text: '第一页正文\n第二段正文', notes: '演讲者备注' },
      { text: '第二页正文' },
    ]);
    writeFileSync(join(workspaceDir, 'slides.pptx'), bytes);
    const result = readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'slides.pptx');
    assert.equal(result.kind, 'pptx');
    assert.deepEqual(
      result.sections.map((section) => section.title),
      ['第 1 页幻灯片', '第 2 页幻灯片'],
    );
    assert.deepEqual(result.sections[0].blocks, [
      { kind: 'paragraph', text: '第一页正文\n第二段正文' },
      { kind: 'paragraph', text: '备注\n演讲者备注' },
    ]);
    assert.deepEqual(result.sections[1].blocks, [{ kind: 'paragraph', text: '第二页正文' }]);
  });

  it('按页读取 PDF 文字层', () => {
    writeFileSync(join(workspaceDir, 'pages.pdf'), pdfBytes(['Hello Page One', 'Second Page']));
    const result = readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'pages.pdf');
    assert.equal(result.kind, 'pdf');
    assert.equal(result.label, 'PDF');
    assert.deepEqual(
      result.sections.map((section) => section.title),
      ['第 1 页', '第 2 页'],
    );
    assert.deepEqual(result.sections[0].blocks, [{ kind: 'paragraph', text: 'Hello Page One' }]);
    assert.deepEqual(result.sections[1].blocks, [{ kind: 'paragraph', text: 'Second Page' }]);
    assert.ok(result.summary.includes('2 页'));
  });

  it('无文字层 PDF 给出明确失败提示', () => {
    writeFileSync(join(workspaceDir, 'blank.pdf'), pdfBytes(['']));
    assert.throws(
      () => readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'blank.pdf'),
      /没有可提取的文字层/,
    );
  });

  it('过长内容截断并标记', () => {
    writeFileSync(
      join(workspaceDir, 'long.docx'),
      docxBytes(['长'.repeat(MAX_DOCUMENT_PREVIEW_CHARS + 100)], []),
    );
    const result = readWorkspaceDocument(new WorkspaceFiles(workspaceDir), 'long.docx');
    assert.equal(result.truncated, true);
    assert.ok(result.summary.includes('已截断'));
    const paragraph = result.sections[0].blocks[0];
    assert.equal(paragraph.kind, 'paragraph');
    if (paragraph.kind === 'paragraph') {
      assert.equal(paragraph.text.endsWith('（内容过长，已截断）'), true);
      assert.ok(paragraph.text.length < MAX_DOCUMENT_PREVIEW_CHARS + 100);
    }
  });

  it('拒绝越界、符号链接、超限与不支持的格式', () => {
    const ws = new WorkspaceFiles(workspaceDir);
    writeFileSync(join(workspaceDir, 'notes.txt'), 'plain text');
    assert.throws(() => readWorkspaceDocument(ws, '../outside.docx'), /路径|工作区/);
    assert.throws(() => readWorkspaceDocument(ws, outsideDocx), /相对路径/);
    assert.throws(() => readWorkspaceDocument(ws, 'notes.txt'), /仅支持预览/);
    if (process.platform !== 'win32') {
      symlinkSync(outsideDocx, join(workspaceDir, 'link.docx'));
      assert.throws(() => readWorkspaceDocument(ws, 'link.docx'), /符号链接/);
    }
    writeFileSync(join(workspaceDir, 'huge.docx'), '');
    truncateSync(join(workspaceDir, 'huge.docx'), MAX_DOCUMENT_PREVIEW_BYTES + 1);
    assert.throws(() => readWorkspaceDocument(ws, 'huge.docx'), /MiB/);
  });
});

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const hasOfficeFixtures = existsSync(join(fixtureDir, 'office-sample.docx'));
const officeFixture = hasOfficeFixtures ? it : it.skip;
officeFixture('读取仓库真实 Office fixture', () => {
  const ws = new WorkspaceFiles(fixtureDir);
  const docx = readWorkspaceDocument(ws, 'office-sample.docx');
  assert.ok(JSON.stringify(docx).includes('Friend 办公文档'));
  assert.equal(
    docx.sections[0].blocks.some((block) => block.kind === 'table'),
    true,
  );
  const xlsx = readWorkspaceDocument(ws, 'office-sample.xlsx');
  assert.equal(
    xlsx.sections.some((section) => section.title.includes('概览')),
    true,
  );
  assert.ok(JSON.stringify(xlsx).includes('设计'));
  const pptx = readWorkspaceDocument(ws, 'office-sample.pptx');
  assert.ok(JSON.stringify(pptx).includes('第一页正文'));
  assert.ok(JSON.stringify(pptx).includes('演讲者备注'));
  const shared = readWorkspaceDocument(ws, 'office-shared-strings.xlsx');
  assert.ok(JSON.stringify(shared).includes('共享字符串甲'));
});

const pdfFixture = existsSync(join(fixtureDir, 'pdf-two-page.pdf')) ? it : it.skip;
pdfFixture('读取仓库真实 PDF fixture', () => {
  const result = readWorkspaceDocument(new WorkspaceFiles(fixtureDir), 'pdf-two-page.pdf');
  assert.equal(result.sections.length, 2);
  const text = JSON.stringify(result);
  assert.ok(text.includes('中文内容测试'));
  assert.ok(text.includes('总结与结论'));
});
