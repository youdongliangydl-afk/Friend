import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker as WorkerThread } from 'node:worker_threads';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFOperatorList, TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import {
  PDF_VERIFICATION_MAX_FOOTERS,
  PDF_VERIFICATION_MAX_PAGES,
  PDF_VERIFICATION_PREVIEW_CHARS,
  type PdfVerificationEvidence,
  type PdfVerificationPage,
} from './verification-receipt';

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

const READ_BUDGET_MS = 8_000;
const MAX_PAGE_CHARS = 120_000;
const MAX_PAGE_ITEMS = 12_000;
const MAX_PAGE_OPERATORS = 100_000;
const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
const nodeRequire = createRequire(filename);

export class PdfVerificationLimit extends Error {}

class PdfPageSyntaxError extends Error {}

type BottomLine = { text: string; withinCrop: boolean; baselineFromBottom: number };
type PdfDiagnostic = {
  repaired: boolean;
  drawingIssue: 'skipped' | { command: string; expected: number; actual: number } | null;
};
type PdfReadContext = {
  checkBudget: () => void;
  audit: () => Promise<PdfDiagnostic>;
  disableAnnotations: number;
  ops: typeof import('pdfjs-dist/legacy/build/pdf.mjs').OPS;
};

function checkPdfEnvelope(bytes: Buffer): void {
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw Error('PDF 文件头无效。');
  // PDF.js recovers some truncated files. Require the final cross-reference
  // marker as well as a readable document before counting a delivery as valid.
  const end = bytes.subarray(-4096).toString('latin1');
  const start = /[\r\n]startxref[ \t\r\n]+(\d+)[ \t\r\n]+%%EOF[\x00\t\n\f\r ]*$/u.exec(end);
  const xref = Number(start?.[1]);
  if (!Number.isSafeInteger(xref) || xref < 1 || xref >= bytes.length)
    throw Error('PDF 文件尾或交叉引用位置无效。');
  if (!/^(?:xref(?=[\x00\t\n\f\r ])|\d+[\x00\t\n\f\r ]+\d+[\x00\t\n\f\r ]+obj\b)/u
      .test(bytes.subarray(xref, xref + 128).toString('latin1')))
    throw Error('PDF 交叉引用位置无效。');
}

async function withPdf<T>(
  bytes: Buffer,
  read: (document: PDFDocumentProxy, context: PdfReadContext) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  checkPdfEnvelope(bytes);
  const { AnnotationMode, getDocument, OPS, PDFWorker, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  signal?.throwIfAborted();
  const resources = dirname(nodeRequire.resolve('pdfjs-dist/package.json'));
  const limit = new PdfVerificationLimit('PDF 解析超过时间预算。');
  const deadline = performance.now() + READ_BUDGET_MS;
  const checkBudget = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw limit;
  };
  let interrupt: (reason: unknown) => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject; });
  const timer = setTimeout(() => interrupt(limit), READ_BUDGET_MS);
  const abort = () => interrupt(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const { port1, port2 } = new MessageChannel();
  let thread: WorkerThread | undefined;
  let proxy: ReturnType<typeof PDFWorker.create> | undefined;
  try {
    thread = new WorkerThread(join(dirname(filename), 'delivery-pdf-worker.mjs'), {
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128 },
      workerData: port2,
      transferList: [port2],
    });
    thread.on('error', (error) => interrupt('code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? new PdfVerificationLimit('PDF 解析超过内存预算。')
      : new PdfVerificationLimit('PDF 解析组件运行失败。')));
    thread.on('exit', () => interrupt(new PdfVerificationLimit('PDF 解析组件提前退出。')));
    // PDF.js uses the DOM Worker type, but only needs the shared MessagePort methods.
    proxy = PDFWorker.create({ port: port1 as unknown as Worker, verbosity: VerbosityLevel.WARNINGS });
    const worker = thread;
    // Check diagnostics on the worker control channel after the corresponding
    // PDF.js operation has finished to avoid depending on inter-port order.
    const audit = () => new Promise<PdfDiagnostic>((resolve) => {
      worker.once('message', resolve);
      worker.postMessage('audit');
    });
    const reading = async () => {
      const task = getDocument({
        worker: proxy,
        data: Uint8Array.from(bytes),
        stopAtErrors: true,
        enableXfa: false,
        useWasm: false,
        useWorkerFetch: false,
        cMapUrl: join(resources, 'cmaps') + sep,
        standardFontDataUrl: join(resources, 'standard_fonts') + sep,
        verbosity: 0,
      });
      try {
        const document = await task.promise;
        checkBudget();
        const diagnostic = await audit();
        if (diagnostic.repaired) throw Error('PDF 页面树或交叉引用异常，解析时触发了结构修复。');
        if (!Number.isSafeInteger(document.numPages) || document.numPages < 1)
          throw Error('PDF 没有可解析页。');
        return await read(document, { checkBudget, audit, disableAnnotations: AnnotationMode.DISABLE, ops: OPS });
      } finally {
        await task.destroy().catch(() => {});
      }
    };
    return await Promise.race([interrupted, reading()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    proxy?.destroy();
    port1.close();
    port2.close();
    await thread?.terminate();
  }
}

// Bounding-box estimates identify off-crop footer text. PDF.js text extraction
// does not establish how glyphs look or whether another object covers them.
function bottomLine(
  page: PDFPageProxy,
  viewport: ReturnType<PDFPageProxy['getViewport']>,
  item: TextItem,
  style: TextContent['styles'][string] | undefined,
) {
  if (!item.str.trim() || !(item.width > 0) || !(item.height > 0)) return;
  const [a, b, c, d, x, y] = item.transform;
  const horizontal = Math.hypot(a, b);
  if (!horizontal || !Math.hypot(c, d)) return;
  const endX = x + a * item.width / horizontal;
  const endY = y + b * item.width / horizontal;
  const [start, end] = [[x, y], [endX, endY]].map(([px, py]) => viewport.convertToViewportPoint(px, py));
  if (!start.every(Number.isFinite) || !end.every(Number.isFinite)) return;
  const baseline = (start[1] + end[1]) / 2;
  if (Math.abs(start[1] - end[1]) > 1 || baseline < viewport.height * 0.8) return;
  const height = item.height * page.userUnit;
  // PDF.js can return NaN for the bundled standard Courier font. Treat
  // unavailable metrics like absent ones, while retaining both crop checks.
  const up = style?.ascent, down = style?.descent;
  const ascent = (up !== undefined && Number.isFinite(up) && up > 0 ? up : 0.9) * height;
  const descent = (down !== undefined && Number.isFinite(down) && down < 0 ? Math.max(0.05, -down) : 0.25) * height;
  const withinCrop = Math.min(start[0], end[0]) >= 0 && Math.max(start[0], end[0]) <= viewport.width &&
    baseline - ascent >= 0 && baseline + descent < viewport.height;
  return {
    key: Math.round(baseline * 10),
    text: item.str,
    baselineFromBottom: Math.round((viewport.height - baseline) * 100) / 100,
    withinCrop,
  };
}

// Inspect only known drawing failures. A searchable text layer over a scan
// can be deliberately invisible, so do not infer a blank page from it.
function textDrawingIssue({ fnArray, argsArray }: PDFOperatorList, ops: PdfReadContext['ops']) {
  const stack: boolean[] = [];
  let hidden = false;
  let hiddenText = false;
  let otherPaint = false;
  for (const [i, op] of fnArray.entries()) {
    // The pinned PDF.js ErrorFont emits no glyphs even with stopAtErrors.
    if (op === ops.setFont && argsArray[i]?.[0] === 'g_font_error')
      return '引用了无效的字体资源，部分文字可能无法绘制。';
    if (op === ops.save) stack.push(hidden);
    else if (op === ops.restore) hidden = stack.pop() ?? false;
    else if (op === ops.setTextRenderingMode) {
      const mode = argsArray[i][0];
      hidden = mode === 3 || mode === 7; // Neither paint nor stroke, or clip only.
    } else if (op === ops.showText && argsArray[i][0]?.length) {
      if (hidden) hiddenText = true;
      else otherPaint = true;
    } else if (op === ops.constructPath || op === ops.rawFillPath || op === ops.shadingFill ||
        op === ops.paintFormXObjectBegin || op === ops.paintXObject ||
        (op >= ops.stroke && op <= ops.closeEOFillStroke) ||
        (op >= ops.paintImageMaskXObject && op <= ops.paintSolidColorImageMask)) {
      otherPaint = true;
    }
  }
  if (hiddenText && !otherPaint) return '只有不可见的文字绘制指令。请检查文字渲染模式。';
}

async function readPage(
  document: PDFDocumentProxy,
  number: number,
  { checkBudget, audit, disableAnnotations, ops }: PdfReadContext,
  seen: Set<string>,
) {
  checkBudget();
  const page = await document.getPage(number);
  try {
    const ref = page.ref && page.ref.num + ':' + page.ref.gen;
    if (!ref || seen.has(ref) || page.pageNumber !== number) throw Error('无效或重复的 PDF 页面引用。');
    seen.add(ref);
    const viewport = page.getViewport({ scale: 1 });
    if (![viewport.height, viewport.width].every((size) => Number.isFinite(size) && size > 0))
      throw Error('PDF 页面大小无效。');
    const operators = await page.getOperatorList({ annotationMode: disableAnnotations });
    checkBudget();
    if (operators.fnArray.length > MAX_PAGE_OPERATORS)
      throw new PdfVerificationLimit('PDF 单页绘制指令超过读取上限。');
    const reader = page.streamTextContent().getReader();
    const lines = new Map<number, BottomLine>();
    // Distinct table cells sometimes render at the very same text origin.
    // Look for repeated collisions, not general bounding-box overlap (which
    // can be ordinary kerning). Never treat a clean scan as a visual proof.
    const origins = new Map<string, string>();
    const collisions = new Set<string>();
    const styles: TextContent['styles'] = Object.create(null);
    const text: string[] = [];
    let charCount = 0;
    let itemCount = 0;
    let ended = false;
    try {
      for (;;) {
        checkBudget();
        const chunk = await reader.read();
        if (chunk.done) {
          ended = true;
          break;
        }
        const { items, styles: newStyles } = chunk.value as TextContent;
        Object.assign(styles, newStyles);
        itemCount += items.length;
        if (itemCount > MAX_PAGE_ITEMS) throw new PdfVerificationLimit('PDF 单页文本超过读取上限。');
        for (const item of items) {
          if (!('str' in item)) continue;
          charCount += item.str.length + 1;
          if (charCount > MAX_PAGE_CHARS)
            throw new PdfVerificationLimit('PDF 单页文本超过读取上限。');
          text.push(item.str, item.hasEOL ? '\n' : '');
          if (collisions.size < 2 && item.width > 0 && item.height >= 4 && item.dir === 'ltr') {
            const [a,b,c,d,x,y] = item.transform;
            const label = normalizeWhitespace(item.str);
            if (a>0 && b===0 && c===0 && d>0 && /[\p{L}\p{N}]/u.test(label)) {
              const [left,top] = viewport.convertToViewportPoint(x,y);
              if (left>=0 && left<viewport.width && top>0 && top<=viewport.height) {
                const origin = Math.round(left*4) + ':' + Math.round(top*4);
                const earlier = origins.get(origin);
                if (!earlier) origins.set(origin,label);
                else if (earlier!==label) collisions.add(origin);
              }
            }
          }
          const line = bottomLine(page, viewport, item, styles[item.fontName]);
          if (!line) continue;
          const prior = lines.get(line.key);
          lines.set(line.key, {
            text: prior ? prior.text + ' ' + line.text : line.text,
            baselineFromBottom: line.baselineFromBottom,
            withinCrop: (prior?.withinCrop ?? true) && line.withinCrop,
          });
        }
      }
    } finally {
      if (!ended) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const result = text.join('').trim();
    return {
      text: result,
      imageOnly: !result && operators.fnArray.some(op =>
        op >= ops.paintImageMaskXObject && op <= ops.paintSolidColorImageMask),
      drawingIssue: textDrawingIssue(operators, ops),
      bottomLines: [...lines.values()].sort((a, b) => a.baselineFromBottom - b.baselineFromBottom),
      repeatedOrigins: collisions.size >= 2,
    };
  } finally {
    page.cleanup();
    const { repaired, drawingIssue } = await audit();
    if (repaired) throw new PdfPageSyntaxError('解析时触发了结构修复。');
    if (drawingIssue === 'skipped')
      throw new PdfPageSyntaxError('解析器跳过了无效的绘制指令。');
    if (drawingIssue)
      throw new PdfPageSyntaxError('绘制指令 ' + drawingIssue.command + ' 需要 ' +
        drawingIssue.expected + ' 个参数，实读 ' + drawingIssue.actual + ' 个。');
  }
}

function normalizeWhitespace(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function receiptText(text: string): string {
  return normalizeWhitespace(text.replace(/[\p{Cc}\p{Cf}]/gu, ' '));
}

export function pdfReceiptExcerpt(text: string): string {
  return receiptText(text).slice(0, PDF_VERIFICATION_PREVIEW_CHARS).replace(/[\ud800-\udbff]$/u, '');
}

interface PdfVerificationFacts {
  pdf: PdfVerificationEvidence;
  failures: string[];
  unverified: string[];
  missingText: string[];
}

/** Read every page within budget, matching extracted text on individual pages. */
function readPdfDelivery(
  bytes: Buffer,
  expected?: PdfDeliveryCheck,
  requiredTexts: readonly string[] = [],
  signal?: AbortSignal,
  textPages?: Map<number, string>,
): Promise<PdfVerificationFacts> {
  return withPdf(bytes, async (document, context) => {
    const pageCount = document.numPages;
    const failures: string[] = [];
    const unverified: string[] = [];
    const pages: PdfVerificationPage[] = [];
    const seen = new Set<string>();
    const footerMatches = new Map<number, boolean>();
    const missingText = new Map(requiredTexts.map((text) => [text, normalizeWhitespace(text)]));
    const footers = expected?.footers ?? [];
    const boundedFooters = footers.slice(0, PDF_VERIFICATION_MAX_FOOTERS);
    const pagesOmitted = Math.max(0, pageCount - PDF_VERIFICATION_MAX_PAGES);
    if (expected?.pageCount !== undefined && expected.pageCount !== pageCount)
      failures.push('PDF 应为 ' + expected.pageCount + ' 页，解析器报告 ' + pageCount + ' 页。');
    if (pagesOmitted) unverified.push('PDF 超过 ' + PDF_VERIFICATION_MAX_PAGES + ' 页，尚有 ' + pagesOmitted + ' 页未读取。');
    if (footers.length > boundedFooters.length) unverified.push('PDF 页脚检查超过数量上限。');
    for (const footer of boundedFooters) {
      if (!Number.isSafeInteger(footer.page) || footer.page < 1 || footer.page > pageCount)
        failures.push('PDF 缺少待核对页脚的第 ' + footer.page + ' 页。');
    }

    for (let page = 1; page <= Math.min(pageCount, PDF_VERIFICATION_MAX_PAGES); page++) {
      context.checkBudget();
      try {
        const { text, bottomLines, repeatedOrigins, drawingIssue, imageOnly } = await readPage(document, page, context, seen);
        if (drawingIssue) throw new PdfPageSyntaxError(drawingIssue);
        const normalizedText = normalizeWhitespace(text);
        const previewText = receiptText(text);
        const preview = pdfReceiptExcerpt(previewText);
        if (!preview) {
          pages.push({ page, status: 'no-text' });
          const note = imageOnly ? '含图片，可能是扫描件，未进行 OCR。' : '可能为空白页或图形。';
          unverified.push('PDF 第 ' + page + ' 页无可抽取文本，' + note);
          continue;
        }
        if (text.includes('\ufffd')) {
          pages.push({ page, status: 'unverified' });
          unverified.push('PDF 第 ' + page + ' 页出现无法解码的字符。');
          continue;
        }
        textPages?.set(page, text);
        if (repeatedOrigins)
          unverified.push('PDF 第 ' + page + ' 页多处不同文字的起点重合，可能叠在一起。请检查各列的横坐标、行距与文字定位指令，重新生成后复核。');
        pages.push({
          page,
          status: 'text',
          text: preview,
          textTruncated: previewText.length > PDF_VERIFICATION_PREVIEW_CHARS,
        });
        for (const [original, needle] of missingText) {
          if (needle && normalizedText.includes(needle)) missingText.delete(original);
        }
        for (const footer of boundedFooters.filter((item) => item.page === page)) {
          const needle = footer.text === undefined ? undefined : normalizeWhitespace(footer.text);
          const found = bottomLines.some((line) => line.withinCrop &&
            (needle === undefined || (needle !== '' && normalizeWhitespace(line.text).includes(needle))));
          footerMatches.set(page, (footerMatches.get(page) ?? true) && found);
          if (!found) {
            const rows = bottomLines.slice(0,3).map(line =>
              line.baselineFromBottom+' 点'+(line.withinCrop?'（框内）':'（可能裁切）'));
            const position = rows.length
              ? '底部文字基线距离下边缘为 '+rows.join('、')+'。请核对文字和边距。'
              : '底部 20% 没有水平文字。请核对页脚绝对位置，避免在正文上连续叠加相对偏移。';
            failures.push('PDF 第 ' + page + ' 页底部裁剪框内未找到所需页脚文字。'+position);
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof PdfVerificationLimit) {
          pages.push({ page, status: 'unverified' });
          unverified.push('PDF 第 ' + page + ' 页未读完。' + error.message);
        } else {
          pages.push({ page, status: 'failed' });
          failures.push('PDF 第 ' + page + ' 页' +
            (error instanceof PdfPageSyntaxError ? error.message : '内容或页面引用无法解析。'));
        }
      }
    }
    return {
      pdf: {
        pageCount, pages, pagesOmitted,
        footerPages: [...footerMatches].filter(([, found]) => found).map(([page]) => page),
      },
      failures,
      unverified,
      missingText: [...missingText.keys()],
    };
  }, signal);
}

export function verifyPdfDelivery(
  bytes: Buffer,
  expected?: PdfDeliveryCheck,
  requiredTexts: readonly string[] = [],
  signal?: AbortSignal,
): Promise<PdfVerificationFacts> {
  return readPdfDelivery(bytes, expected, requiredTexts, signal);
}

/** Keep the original line breaks in memory only. Receipts still carry short excerpts. */
export async function readPdfDeliveryText(bytes: Buffer) {
  const textPages = new Map<number, string>();
  const { pdf, failures, unverified } = await readPdfDelivery(bytes, undefined, [], undefined, textPages);
  return { pdf, failures, unverified, textPages };
}

/** A bounded text preview of the requested version, never a visual-layout verdict. */
export function previewPdfDelivery(bytes: Buffer, requested?: unknown) {
  return withPdf(bytes, async (document, context) => {
    const pageCount = document.numPages;
    if (requested !== undefined && (typeof requested !== 'number' || !Number.isSafeInteger(requested) ||
        requested < 1 || requested > pageCount)) throw Error('归档 PDF 页码无效。');
    const numbers = typeof requested === 'number' ? [requested] : [...new Set([1, Math.min(2,pageCount), pageCount])];
    const pages = [];
    const seen = new Set<string>();
    for (const page of numbers) {
      const {text,bottomLines} = await readPage(document, page, context, seen);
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
export async function inspectPdfDelivery(
  bytes: Buffer,
  expected: PdfDeliveryCheck | undefined,
  requirement: string,
): Promise<PdfDeliveryFacts> {
  const { pdf, failures, unverified } = await verifyPdfDelivery(bytes, {
    pageCount: expected?.pageCount,
    footers: expected?.footers ?? requestedFooterChecks(requirement),
  });
  return { pageCount: pdf.pageCount, footerPages: pdf.footerPages, failures: [...failures, ...unverified] };
}

/** Read-only raster of a single accepted PDF page. Same restricted parser,
 * no links, scripts, external downloads, annotations or source paths. */
export async function deliveryPdfPage(bytes: Buffer, number: number, thumbnails = false) {
  if (!Number.isInteger(number) || number < 1 || number > PDF_VERIFICATION_MAX_PAGES || bytes.length > 12 * 1024 * 1024) return;
  return withPdf(bytes, async (document, ctx) => {
    if (number > document.numPages) return;
    async function raster(index: number, small: boolean) {
      const page = await document.getPage(index);
      const size = page.getViewport({ scale: 1 });
      if (!(size.width > 0 && size.height > 0 && Number.isFinite(size.width + size.height))) return;
      const scale = small ? Math.min(176 / size.width, 136 / size.height) : Math.min(1500 / size.width, 1050 / size.height, 3);
      const viewport = page.getViewport({ scale });
      const factory = document.canvasFactory as {
        create(w: number, h: number): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
        destroy(c: unknown): void;
      };
      const target = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      try {
        ctx.checkBudget();
        await page.render({ canvas: target.canvas, canvasContext: target.context, viewport,
          annotationMode: ctx.disableAnnotations, background: 'white' }).promise;
        ctx.checkBudget();
        const png = target.canvas.toDataURL('image/png');
        if (png.startsWith('data:image/png;base64,') && png.length < (small ? 120_000 : 5_000_000)) return png;
      } finally { factory.destroy(target); page.cleanup(); }
    }
    const data = await raster(number, false);
    if (!data) return;
    // A thumbnail failure never substitutes a different page. Large books keep
    // their numbered fallback buttons and the normal page rendering budget.
    const strip: Record<number, string> = {};
    if (thumbnails) {
      const stop = performance.now() + 1_200;
      for (let i = 1; i <= Math.min(document.numPages, PDF_VERIFICATION_MAX_PAGES) && performance.now() < stop; i++) {
        const image = await raster(i, true).catch(() => undefined);
        if (image) strip[i] = image;
      }
    }
    return { page: number, pageCount: document.numPages, data, ...(thumbnails && { thumbnails: strip }) };
  });
}

export async function voicePageImage(bytes: Buffer, number: number) {
  return (await deliveryPdfPage(bytes, number))?.data;
}

export async function deliveryPdfCount(bytes: Buffer) {
  if (bytes.length > 12 * 1024 * 1024) return;
  return withPdf(bytes, async document => document.numPages);
}
