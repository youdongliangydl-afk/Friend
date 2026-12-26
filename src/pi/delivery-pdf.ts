export interface PdfDeliveryCheck {
  pageCount?: number;
  footers?: readonly { page: number; text?: string }[];
}

export interface PdfDeliveryFacts {
  pageCount: number;
  footerPages: number[];
  failures: string[];
}

const chinesePages = '一二三四五六七八九十';

function requestedFooterChecks(requirement: string): NonNullable<PdfDeliveryCheck['footers']> {
  const pages = new Set<number>();
  for (const clause of requirement.split(/[，。,;；。！？!?\n]/u)) {
    if (/(?:不要|不用|无需|不必|移除|去掉|取消|忽略)|\b(?:skip|ignore|remove|omit|no)\b/iu.test(clause)) continue;
    const match = /第\s*(\d{1,3}|[一二三四五六七八九十])\s*页\s*(?:的\s*)?页脚|footer\s+(?:on\s+)?page\s+(\d{1,3})\b|page\s+(\d{1,3})\s+footer\b/iu.exec(clause);
    if (!match) continue;
    const pageText = match[1] ?? match[2] ?? match[3];
    const page = /^\d+$/.test(pageText) ? Number(pageText) : chinesePages.indexOf(pageText) + 1;
    if (page > 0) pages.add(page);
  }
  return [...pages].map((page) => ({ page }));
}

type Pdf = import('pdfjs-dist/legacy/build/pdf.mjs').PDFDocumentProxy;

async function withPdf<T>(bytes: Buffer, read: (document: Pdf) => Promise<T>) {
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw Error('PDF 格式无效。');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: Uint8Array.from(bytes), stopAtErrors: true, verbosity: 0 });
  try {
    const document = await task.promise;
    if (!Number.isSafeInteger(document.numPages) || document.numPages < 1) throw Error('PDF 没有可读页。');
    return await read(document);
  } finally {
    await task.destroy();
  }
}

// Bottom-of-page text can be extracted even when a glyph is cut off. Reuse the
// same crop geometry for the independent check and the assistant's readback.
async function readPage(document: Pdf, number: number) {
  const page = await document.getPage(number);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const lines = new Map<number, { text: string; withinCrop: boolean; baselineFromBottom: number }>();
    const text: string[] = [];
    for (const item of content.items) {
      if (!('str' in item)) continue;
      text.push(item.str, item.hasEOL ? '\n' : ' ');
      if (!item.str.trim() || !(item.width > 0) || !(item.height > 0)) continue;
      const [a, b, c, d, x, y] = item.transform;
      const horizontal = Math.hypot(a, b);
      if (!horizontal || !Math.hypot(c, d)) continue;
      const endX = x + a * item.width / horizontal;
      const endY = y + b * item.width / horizontal;
      const [start, end] = [[x, y], [endX, endY]].map(([px, py]) => viewport.convertToViewportPoint(px, py));
      const baseline = (start[1] + end[1]) / 2;
      if (Math.abs(start[1] - end[1]) > 1 || baseline < viewport.height * 0.8) continue;
      const ascent = (content.styles[item.fontName]?.ascent ?? 0.8) * item.height;
      const descent = Math.max(0.05, -(content.styles[item.fontName]?.descent ?? -0.2)) * item.height;
      const withinCrop = Math.min(start[0], end[0]) >= 0 && Math.max(start[0], end[0]) <= viewport.width &&
        baseline - ascent >= 0 && baseline + descent < viewport.height;
      const key = Math.round(baseline * 10);
      const prior = lines.get(key);
      lines.set(key, {
        text: prior ? prior.text + ' ' + item.str : item.str,
        baselineFromBottom: Math.round((viewport.height - baseline) * 100) / 100,
        withinCrop: (prior?.withinCrop ?? true) && withinCrop,
      });
    }
    return { text: text.join('').trim(), bottomLines: [...lines.values()].sort((a,b) =>
      a.baselineFromBottom - b.baselineFromBottom) };
  } finally {
    page.cleanup();
  }
}

/** A bounded text preview of the requested version, never a visual-layout verdict. */
export function previewPdfDelivery(bytes: Buffer, requested?: unknown) {
  return withPdf(bytes, async (document) => {
    const pageCount = document.numPages;
    if (requested !== undefined && (typeof requested !== 'number' || !Number.isSafeInteger(requested) ||
        requested < 1 || requested > pageCount)) throw Error('归档 PDF 页码无效。');
    const numbers = typeof requested === 'number' ? [requested] : [...new Set([1, Math.min(2,pageCount), pageCount])];
    const pages = [];
    for (const page of numbers) {
      const {text,bottomLines} = await readPage(document,page);
      pages.push({
        page, text:text.slice(0,3200), textTruncated:text.length>3200,
        bottomLines:bottomLines.slice(0,6).map((line)=>({...line,text:line.text.slice(0,160)})),
        linesTruncated:bottomLines.length>6 || bottomLines.some((line)=>line.text.length>160),
      });
    }
    return { kind:'pdf' as const, pageCount, pagesOmitted:pageCount-pages.length, pages };
  });
}

/** Inspect the PDF page tree and locate the requested footer inside the visible crop box. */
export function inspectPdfDelivery(
  bytes: Buffer,
  expected: PdfDeliveryCheck | undefined,
  requirement: string,
): Promise<PdfDeliveryFacts> {
  return withPdf(bytes, async (document) => {
    const pageCount = document.numPages;
    const failures: string[] = [];
    const footerPages: number[] = [];
    const footers = expected?.footers ?? requestedFooterChecks(requirement);
    if (expected?.pageCount !== undefined && expected.pageCount !== pageCount)
      failures.push('PDF 应为 ' + expected.pageCount + ' 页，实读为 ' + pageCount + ' 页。');
    for (const check of footers) {
      if (!Number.isSafeInteger(check.page) || check.page < 1 || check.page > pageCount) {
        failures.push('PDF 缺少待核对页脚的第 ' + check.page + ' 页。');
        continue;
      }
      const {bottomLines} = await readPage(document,check.page);
      const requiredText = check.text?.normalize('NFC');
      if (!bottomLines.some(({withinCrop,text}) => withinCrop &&
          (requiredText === undefined || text.normalize('NFC').includes(requiredText)))) {
        failures.push('PDF 第 ' + check.page + ' 页未找到完整、可见的页脚文字。');
      } else footerPages.push(check.page);
    }
    await document.getPage(1);
    if (pageCount > 1) await document.getPage(pageCount);
    return { pageCount, footerPages, failures };
  });
}
