import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { workbookRows } from '../desktop/office-text';
import { quoteCalculationIsValid, type QuoteCalculation, type QuoteItem } from './quote-book';

type WorkbookTarget = { directory: string; fileId: string; calculation: QuoteCalculation };
export type QuoteWorkbookResult =
  | { status: 'verified'; path: string; sha256: string; created: boolean }
  | { status: 'missing' }
  | { status: 'mismatch' | 'unknown'; verifiedItems: QuoteItem[]; observedTotalCents?: number };

const XLSX_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OOXML_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const PACKAGE_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const PROLOG = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAX_WORKBOOK = 256 * 1024;
const SHEET_NAME = '报价明细';
const TOTAL = '合计';
const BUDGET = '预算';
const REMAINING = '预算余额';

const styles = `<styleSheet xmlns="${XLSX_MAIN}">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;[Red]-#,##0.00;0.00"/></numFmts>
  <fonts count="4">
    <font><sz val="11"/><color rgb="FF1F3042"/><name val="PingFang SC"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="PingFang SC"/></font>
    <font><b/><sz val="11"/><color rgb="FF1A3654"/><name val="PingFang SC"/></font>
    <font><b/><sz val="15"/><color rgb="FF1A3654"/><name val="PingFang SC"/></font>
  </fonts>
  <fills count="5">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF254B70"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEAF1F7"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF4F7FA"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="9">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1" indent="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" indent="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="0" xfId="0" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1" indent="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="4" borderId="0" xfId="0" applyNumberFormat="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" indent="1"/></xf>
    <xf numFmtId="164" fontId="2" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center" indent="1"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function xmlText(value: string): string {
  // Escape literal Excel escape sequences before serializing the value as inline text.
  return value.replace(/_x[\da-f]{4}_/giu, match => '_x005F_' + match.slice(1))
    .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function decimal(cents: number): string {
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return (cents < 0 ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

function textCell(ref: string, style: number, value: string): string {
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
}

function amountCell(ref: string, style: number, cents: number): string {
  return `<c r="${ref}" s="${style}" t="n"><v>${decimal(cents)}</v></c>`;
}

function amountRow(row: number, name: string, cents: number, summary = false): string {
  const alternating = row % 2 === 0;
  const units = [...name].reduce((width, char) => width + (/^[\u0020-\u007e]$/u.test(char) ? 1 : 2), 0);
  const height = Math.max(25, 8 + 15 * Math.ceil(units / 38));
  return `<row r="${row}" ht="${height}" customHeight="1">` +
    textCell('A' + row, summary ? 6 : alternating ? 4 : 0, name) +
    amountCell('B' + row, summary ? 7 : alternating ? 5 : 3, cents) + '</row>';
}

function amountHeading(calculation: QuoteCalculation): string {
  return `金额（${calculation.currency}）`;
}

function workbookBytes(calculation: QuoteCalculation): Uint8Array {
  const summary = calculation.items.length + 3;
  const lastRow = summary + 2;
  const sheet = `<worksheet xmlns="${XLSX_MAIN}">
  <dimension ref="A1:B${lastRow}"/>
  <sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A3" sqref="A3"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="25"/>
  <cols><col min="1" max="1" width="42" customWidth="1"/><col min="2" max="2" width="24" customWidth="1"/></cols>
  <sheetData>
  <row r="1" ht="34" customHeight="1">${textCell('A1', 1, SHEET_NAME)}</row>
  <row r="2" ht="27" customHeight="1">${textCell('A2', 2, '项目')}${textCell('B2', 8, amountHeading(calculation))}</row>
  ${calculation.items.map((item, index) => amountRow(index + 3, item.name, item.amountCents)).join('')}
  ${amountRow(summary, TOTAL, calculation.totalCents, true)}
  ${amountRow(summary + 1, BUDGET, calculation.budgetCents, true)}
  ${amountRow(lastRow, REMAINING, calculation.remainingCents, true)}
  </sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>
  <pageMargins left="0.5" right="0.5" top="0.5" bottom="0.5" header="0.25" footer="0.25"/>
  </worksheet>`;
  const parts = {
    '[Content_Types].xml': `<Types xmlns="${PACKAGE_TYPES}">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${XLSX_MAIN}" xmlns:r="${OOXML_REL}"><bookViews><workbookView/></bookViews><sheets><sheet name="${SHEET_NAME}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PACKAGE_REL}">
      <Relationship Id="rId1" Type="${OOXML_REL}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${OOXML_REL}/styles" Target="styles.xml"/>
    </Relationships>`,
    'xl/worksheets/sheet1.xml': sheet,
    'xl/styles.xml': styles,
  };
  // Stable archive bytes let interrupted writes be recognized across restarts.
  return zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, strToU8(PROLOG + value)])), {
    level: 0, mtime: new Date(2026, 0, 1),
  });
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function exactCents(text: string): number | undefined {
  if (!/^-?\d+\.\d{2}$/u.test(text)) return;
  const cents = Number(text.replace('.', ''));
  if (Number.isSafeInteger(cents)) return cents;
}

function verifyWorkbook(bytes: Uint8Array, calculation: QuoteCalculation): { matched: boolean; verifiedItems: QuoteItem[]; observedTotalCents?: number } {
  let warning = false;
  const rows = Array.from(workbookRows(bytes, () => { warning = true; }));
  if (warning) return { matched: false, verifiedItems: [] };
  const titleRow = rows[0];
  const header = rows[1];
  const layout = rows.every((row, index) => row.sheet === SHEET_NAME && row.row === String(index + 1) &&
    row.cells.length === (index === 0 ? 1 : 2) &&
    row.cells.every((cell, column) => cell.ref === `${column === 0 ? 'A' : 'B'}${index + 1}`));
  const heading = titleRow?.cells[0]?.text === SHEET_NAME && header?.cells[0]?.text === '项目' &&
    header?.cells[1]?.text === amountHeading(calculation);
  const data = rows.slice(2).map(row => ({
    name: (row.cells[0]?.text ?? '').replace(/_x005F_(x[\da-f]{4}_)/giu, '_$1'),
    amountCents: exactCents(row.cells[1]?.text ?? ''),
  }));
  const counts = new Map<string, number>();
  for (const row of data) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  const amountByName = new Map(data.map(row => [row.name, row.amountCents]));
  const observedTotalCents = layout && heading && counts.get(TOTAL) === 1 ? amountByName.get(TOTAL) : undefined;
  const verifiedItems = layout && heading ? calculation.items.filter(item =>
    counts.get(item.name) === 1 && amountByName.get(item.name) === item.amountCents,
  ) : [];
  const summary = data.slice(calculation.items.length);
  const matched = layout && heading && data.length === calculation.items.length + 3 &&
    calculation.items.every((item, index) => data[index].name === item.name && data[index].amountCents === item.amountCents) &&
    summary[0]?.name === TOTAL && observedTotalCents === calculation.totalCents &&
    summary[1]?.name === BUDGET && summary[1]?.amountCents === calculation.budgetCents &&
    summary[2]?.name === REMAINING && summary[2]?.amountCents === calculation.remainingCents;
  return { matched, verifiedItems, ...(observedTotalCents !== undefined && { observedTotalCents }) };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

async function privateDirectory(directory: string): Promise<string> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077 ||
      typeof process.getuid === 'function' && info.uid !== process.getuid()) throw Error('交付目录不可用');
  return realpath(directory);
}

async function readBounded(path: string): Promise<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_WORKBOOK)) throw Error('无法读取原表格');
    const bytes = Buffer.alloc(Number(before.size));
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) throw Error('表格读取未完成');
      filled += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs)
      throw Error('表格在核对时发生变化');
    return bytes;
  } finally {
    await file.close();
  }
}

function unknown(): QuoteWorkbookResult {
  return { status: 'unknown', verifiedItems: [] };
}

async function readReceipt(path: string, calculation: QuoteCalculation, expectedHash: string, created: boolean): Promise<QuoteWorkbookResult> {
  try {
    const bytes = await readBounded(path);
    const { matched, ...evidence } = verifyWorkbook(bytes, calculation);
    const sha256 = hash(bytes);
    if (!matched || sha256 !== expectedHash) return { status: 'mismatch', ...evidence };
    return { status: 'verified', path, sha256, created };
  } catch (error) {
    return hasCode(error, 'ENOENT') ? { status: 'missing' } : unknown();
  }
}

function validTarget(input: WorkbookTarget): boolean {
  return !!input && typeof input.directory === 'string' && isAbsolute(input.directory) &&
    typeof input.fileId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/u.test(input.fileId) &&
    quoteCalculationIsValid(input.calculation);
}

function workbookName(fileId: string): string {
  return `报价明细-${fileId}.xlsx`;
}

/** Recover only the predeclared artifact. Even a missing file is not regenerated here. */
export async function recoverQuoteWorkbook(input: WorkbookTarget): Promise<QuoteWorkbookResult> {
  if (!validTarget(input)) return unknown();
  try {
    const directory = await privateDirectory(input.directory);
    const path = join(directory, workbookName(input.fileId));
    return readReceipt(path, input.calculation, hash(workbookBytes(input.calculation)), false);
  } catch (error) {
    return hasCode(error, 'ENOENT') ? { status: 'missing' } : unknown();
  }
}

/** Publish one new private file after independent cell-level readback, preserving any existing version. */
export async function writeQuoteWorkbook(input: WorkbookTarget): Promise<QuoteWorkbookResult> {
  if (!validTarget(input)) return unknown();
  try {
    await mkdir(input.directory, { recursive: true, mode: 0o700 });
    const directory = await privateDirectory(input.directory);
    const path = join(directory, workbookName(input.fileId));
    const bytes = workbookBytes(input.calculation);
    const expectedHash = hash(bytes);
    const existing = await readReceipt(path, input.calculation, expectedHash, false);
    if (existing.status !== 'missing') return existing;

    const temporary = join(directory, `.${randomUUID()}.tmp`);
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      const staged = await readReceipt(temporary, input.calculation, expectedHash, false);
      if (staged.status !== 'verified') return staged.status === 'missing' ? unknown() : staged;
      try {
        await link(temporary, path);
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        return readReceipt(path, input.calculation, expectedHash, false);
      }
      const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      const committed = await readReceipt(path, input.calculation, expectedHash, true);
      return committed.status === 'missing' ? unknown() : committed;
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  } catch {
    return unknown();
  }
}
