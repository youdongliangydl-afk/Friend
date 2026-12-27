import { extname } from 'node:path';
import { extractOfficeText, workbookRows } from '../desktop/office-text';
import { readPdfDeliveryText, PdfVerificationLimit } from './delivery-pdf';
import {
  MAX_DOCUMENT_PREVIEW_BYTES,
  MAX_DOCUMENT_PREVIEW_CHARS,
  MAX_DOCUMENT_PREVIEW_COLUMNS,
} from './document-preview';

interface OfficeRow {
  row: number;
  cells: string[];
  sheet?: string;
  page?: number;
}

interface OfficeRows {
  rows: OfficeRow[];
  pageCount?: number;
  complete: boolean;
  reason?: string;
}

const maxRows = 4096;
const maxCells = 40_960;
const maxCellChars = 8192;
const tooLarge = '超出逐行预览上限，未读取完整内容。';
type Warn = (message: string) => void;

function* sheetRows(bytes: Buffer, warn: Warn): Generator<OfficeRow> {
  let lastSheet = '', previous = 0, headerWidth = 0;
  for (const { sheet, row, cells } of workbookRows(bytes, warn)) {
    if (lastSheet !== sheet) {
      lastSheet = sheet;
      previous = headerWidth = 0;
    }
    // Never use the index in a list of nonempty rows as a spreadsheet coordinate.
    const ref = row ?? cells.find(cell => cell.ref)?.ref?.replace(/^[A-Za-z]+/u, '');
    if (ref === undefined) warn('部分行未标行号，按文件顺序展示。');
    const number = ref === undefined ? previous + 1 : Number(ref);
    if ((ref !== undefined && !/^[1-9]\d{0,6}$/u.test(ref)) || number > 1_048_576 || number <= previous)
      throw new Error('工作表行号无效');
    previous = number;
    const values: string[] = [];
    for (const cell of cells) {
      if (!cell.ref) warn('部分单元格未标列号，按文件顺序展示。');
      else if (Number(/^[A-Za-z]{1,3}([1-9]\d{0,6})$/u.exec(cell.ref)?.[1]) !== number)
        throw new Error('单元格行号不一致');
      if (cell.index < values.length) throw new Error('重复的单元格');
      if (cell.index >= MAX_DOCUMENT_PREVIEW_COLUMNS) {
        warn(tooLarge);
        break;
      }
      while (values.length < cell.index) values.push('');
      values.push(cell.text);
    }
    if (!values.some(value => value !== '')) continue;
    if (!headerWidth) headerWidth = values.length;
    while (values.length < headerWidth) values.push('');
    yield { sheet, row: number, cells: values };
  }
}

function* textRows(text: string, page?: number): Generator<OfficeRow> {
  const lines = text.split(/\r\n?|\n/u, maxRows + 1);
  for (const [index, line] of lines.entries())
    yield { row: index + 1, cells: [line], ...(page !== undefined && { page }) };
}

function* pdfRows({ pdf, textPages }: Awaited<ReturnType<typeof readPdfDeliveryText>>) {
  // Empty rows preserve page navigation without adding synthetic text to the evidence.
  for (const { page } of pdf.pages) yield* textRows(textPages.get(page) ?? '', page);
}

/** The caller has authorized and checked this snapshot. The path selects a decoder only.
 * Complete refers to text/cell extraction, not a verdict about the document's claims or layout. */
export async function officeRows(path: string, bytes: Buffer): Promise<OfficeRows> {
  const extension = extname(path).toLowerCase();
  const rows: OfficeRow[] = [];
  const warnings = new Set<string>();
  const warn = (message: string) => { warnings.add(message); };
  let source: Iterable<OfficeRow>;
  let pageCount: number | undefined;
  if (bytes.length > MAX_DOCUMENT_PREVIEW_BYTES) return { rows, complete: false, reason: tooLarge };
  try {
    if (extension === '.pdf') {
      const result = await readPdfDeliveryText(bytes);
      pageCount = result.pdf.pageCount;
      result.failures.forEach(warn);
      result.unverified.forEach(warn);
      source = pdfRows(result);
    } else if (extension === '.xlsx') {
      source = sheetRows(bytes, warn);
    } else if (extension === '.docx' || extension === '.pptx') {
      warn('仅按提取后的文本行预览，无法确认原页码、版式或图片内容。');
      source = textRows(extractOfficeText(extension, bytes).text);
    } else {
      return { rows, complete: false, reason: '此格式不支持归档文档预览。' };
    }

    let count = 0, chars = 0;
    for (const row of source) {
      count += row.cells.length;
      chars += (row.sheet?.length ?? 0) + row.cells.reduce((sum, cell) => sum + cell.length, 0);
      if (rows.length >= maxRows || count > maxCells || chars > MAX_DOCUMENT_PREVIEW_CHARS ||
          row.cells.some(cell => cell.length > maxCellChars)) {
        warn(tooLarge);
        break;
      }
      if (row.cells.some(cell => /[\0\ufffd]/u.test(cell))) warn('存在无法解码的字符。');
      rows.push(row);
    }
    if (!rows.length && !warnings.size) warn('归档中没有可定位的文字。');
    return {
      rows, ...(pageCount !== undefined && { pageCount }),
      complete: !warnings.size, ...(warnings.size && { reason: [...warnings].join('') }),
    };
  } catch (error) {
    // A damaged or protected archive must not cause a retry against a live workspace file.
    let reason = '归档文档无法读取，可能已损坏、受保护或格式不受支持。';
    if (error instanceof Error && error.name === 'PasswordException') reason = '归档 PDF 有密码保护，无法读取。';
    else if (error instanceof PdfVerificationLimit) reason = error.message;
    else if (error instanceof Error && error.message.includes('过大')) reason = tooLarge;
    return { rows: [], complete: false, reason };
  }
}
