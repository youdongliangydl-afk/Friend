/** Safe, bounded plain-text preview of workspace PDF and OOXML documents. */
import { basename, relative, sep } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { extractOfficeText } from '../desktop/office-text';
import { extractPdfText } from './pdf-text';
import {
  documentPreviewKind,
  type DocumentBlock,
  type DocumentPreviewKind,
  type DocumentPreviewResult,
  type DocumentSection,
} from './shared';

export const MAX_DOCUMENT_PREVIEW_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_PREVIEW_CHARS = 200_000;
export const MAX_DOCUMENT_PREVIEW_COLUMNS = 64;
export const DOCUMENT_PREVIEW_NOTICE =
  '正文预览：仅提取文档中的可读文字，不渲染原版版式，也不识别图片中的文字（无 OCR）。';

const TYPE_LABEL: Record<DocumentPreviewKind, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PowerPoint',
};

function errorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error && error.message ? error.message : fallback;
  return message.replace('PDF 有密码保护，暂时无法作为附件读取。', 'PDF 有密码保护，无法预览正文。');
}

function splitCells(line: string): string[] {
  const cells = line.split('\t').map((cell) => cell.trim());
  if (cells.length > MAX_DOCUMENT_PREVIEW_COLUMNS) {
    return [...cells.slice(0, MAX_DOCUMENT_PREVIEW_COLUMNS - 1), '…'];
  }
  return cells;
}

function sectionBlocks(text: string): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  let paragraph: string[] = [];
  let table: string[][] = [];
  const flushParagraph = () => {
    const value = paragraph.join('\n').trim();
    if (value) blocks.push({ kind: 'paragraph', text: value });
    paragraph = [];
  };
  const flushTable = () => {
    if (table.length) blocks.push({ kind: 'table', rows: table });
    table = [];
  };
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/[ \t]+$/g, '');
    if (!line.trim()) {
      flushTable();
      flushParagraph();
      continue;
    }
    if (line.includes('\t')) {
      flushParagraph();
      table.push(splitCells(line));
    } else {
      flushTable();
      paragraph.push(line);
    }
  }
  flushTable();
  flushParagraph();
  return blocks;
}

function sheetBlocks(lines: string[]): DocumentBlock[] {
  const rows = lines.filter((line) => line.trim()).map(splitCells);
  return rows.length ? [{ kind: 'table', rows }] : [];
}

function splitSections(
  text: string,
  pattern: RegExp,
  title: (match: RegExpExecArray) => string,
  fallback: string,
): { title: string; lines: string[] }[] {
  const out: { title: string; lines: string[] }[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const match = pattern.exec(line);
    if (match) {
      out.push({ title: title(match), lines: [] });
      continue;
    }
    if (!out.length) out.push({ title: fallback, lines: [] });
    out[out.length - 1].lines.push(line);
  }
  if (!out.length) out.push({ title: fallback, lines: [] });
  return out;
}

function docxSections(text: string): DocumentSection[] {
  return [{ id: 'body', title: '正文', blocks: sectionBlocks(text) }];
}

function xlsxSections(text: string): DocumentSection[] {
  return splitSections(
    text,
    // extractOfficeText normalizes NFKC, turning the full-width header colon into ':'.
    /^--- 工作表[:：](.*) ---$/,
    (match) => `工作表：${match[1].trim()}`,
    '工作表',
  ).map((section, index) => ({
    id: `sheet-${index + 1}`,
    title: section.title,
    blocks: sheetBlocks(section.lines),
  }));
}

function pptxSections(text: string): DocumentSection[] {
  return splitSections(
    text,
    /^--- 第 (\d+) 页幻灯片 ---$/,
    (match) => `第 ${match[1]} 页幻灯片`,
    '幻灯片',
  ).map((slide, index) => {
    const notesAt = slide.lines.findIndex((line) => /^--- 第 \d+ 页备注 ---$/.test(line));
    const body = notesAt >= 0 ? slide.lines.slice(0, notesAt) : slide.lines;
    const notes =
      notesAt >= 0
        ? slide.lines
            .slice(notesAt + 1)
            .join('\n')
            .trim()
        : '';
    const blocks = sectionBlocks(body.join('\n'));
    if (notes) blocks.push({ kind: 'paragraph', text: `备注\n${notes}` });
    return { id: `slide-${index + 1}`, title: slide.title, blocks };
  });
}

function pdfSections(pages: string[]): DocumentSection[] {
  return pages.map((page, index) => ({
    id: `page-${index + 1}`,
    title: `第 ${index + 1} 页`,
    blocks: sectionBlocks(page.normalize('NFKC')),
  }));
}

function sectionChars(section: DocumentSection): number {
  return section.blocks.reduce((total, block) => {
    if (block.kind === 'paragraph') return total + block.text.length;
    return (
      total +
      block.rows.reduce(
        (rowTotal, row) => rowTotal + row.reduce((cellTotal, cell) => cellTotal + cell.length + 1, 0),
        0,
      )
    );
  }, 0);
}

function truncateSections(
  sections: DocumentSection[],
  limit: number,
): { sections: DocumentSection[]; truncated: boolean } {
  if (sections.reduce((total, section) => total + sectionChars(section), 0) <= limit) {
    return { sections, truncated: false };
  }
  const suffix = '\n…（内容过长，已截断）';
  let remaining = limit;
  const out: DocumentSection[] = [];
  for (const section of sections) {
    if (remaining <= 0) break;
    const blocks: DocumentBlock[] = [];
    for (const block of section.blocks) {
      if (remaining <= 0) break;
      if (block.kind === 'paragraph') {
        if (block.text.length > remaining) {
          const room = Math.max(0, remaining - suffix.length);
          blocks.push({ kind: 'paragraph', text: block.text.slice(0, room) + suffix });
          remaining = 0;
          break;
        }
        remaining -= block.text.length;
        blocks.push(block);
      } else {
        const rows: string[][] = [];
        for (const row of block.rows) {
          if (remaining <= 0) break;
          const cells: string[] = [];
          for (const cell of row) {
            if (remaining <= 0) break;
            if (cell.length > remaining) {
              cells.push(cell.slice(0, Math.max(0, remaining - 1)) + '…');
              remaining = 0;
              break;
            }
            remaining -= cell.length + 1;
            cells.push(cell);
          }
          if (cells.length) rows.push(cells);
        }
        if (rows.length) blocks.push({ kind: 'table', rows });
      }
    }
    out.push({ ...section, blocks });
  }
  return { sections: out.length ? out : sections, truncated: true };
}

export function readWorkspaceDocument(ws: WorkspaceFiles, path: string): DocumentPreviewResult {
  const requestedKind = documentPreviewKind(path);
  if (!requestedKind) throw new Error('仅支持预览工作区内的 PDF、DOCX、XLSX、PPTX 文档。');
  let absolute: string;
  try {
    absolute = ws.target(path);
  } catch (error) {
    throw new Error(errorMessage(error, '无法安全读取这份文档。'));
  }
  const canonicalPath = relative(ws.root, absolute).split(sep).join('/');
  const kind = documentPreviewKind(canonicalPath);
  if (!kind || kind !== requestedKind) throw new Error('仅支持预览工作区内的 PDF、DOCX、XLSX、PPTX 文档。');

  let bytes: Buffer, hash: string;
  try {
    ({ bytes, hash } = ws.readPreviewSnapshot(canonicalPath, MAX_DOCUMENT_PREVIEW_BYTES));
  } catch (error) {
    throw new Error(errorMessage(error, '无法安全读取这份文档。'));
  }

  let summary: string;
  let sections: DocumentSection[];
  try {
    if (kind === 'pdf') {
      const parsed = extractPdfText(bytes);
      const pages = parsed.pages.length ? parsed.pages : Array.from({ length: parsed.pageCount }, () => '');
      sections = pdfSections(pages);
      if (!sections.some((section) => section.blocks.length))
        throw new Error('PDF 没有可提取的文字层（可能是扫描件），正文预览不进行 OCR。');
      summary = `PDF 正文 · ${parsed.pageCount || sections.length} 页`;
    } else {
      const parsed = extractOfficeText('.' + kind, bytes);
      sections =
        kind === 'xlsx'
          ? xlsxSections(parsed.text)
          : kind === 'pptx'
            ? pptxSections(parsed.text)
            : docxSections(parsed.text);
      summary = parsed.label;
    }
  } catch (error) {
    throw new Error(errorMessage(error, '无法读取这份文档。'));
  }

  const clipped = truncateSections(sections, MAX_DOCUMENT_PREVIEW_CHARS);
  return {
    ...(kind === 'pdf' && { hash }),
    path: canonicalPath,
    name: basename(canonicalPath),
    kind,
    label: TYPE_LABEL[kind],
    summary: clipped.truncated ? `${summary} · 已截断` : summary,
    notice: DOCUMENT_PREVIEW_NOTICE,
    sections: clipped.sections,
    truncated: clipped.truncated,
  };
}
