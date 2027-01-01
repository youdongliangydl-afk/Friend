import { zipSync } from 'fflate';
import { marked } from 'marked';
import type { BotContent, BotFormat } from './bots-contract';

const formats = new Set<BotFormat>(['html', 'xlsx', 'md', 'txt', 'csv']);
export const botSourceLimit = 64 * 1024;
const rowLimit = 256;
const columnLimit = 64;
const invalidText = /[\x00-\x08\x0b\x0c\x0e-\x1f\uD800-\uDFFF\uFFFE\uFFFF]/u;
const invalidName = /[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;

export function fileName(name: unknown): string {
  if (typeof name !== 'string' || !name.length || name.length > 160 ||
    Buffer.byteLength(name) > 160 || invalidText.test(name))
    throw new Error('文件名称无效');
  const canonical = name.normalize('NFKC');
  if (canonical !== canonical.trim() || canonical.startsWith('.') || canonical.endsWith('.') ||
    invalidName.test(canonical) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(canonical))
    throw new Error('文件名称无效');
  return name;
}

export function nameKey(name: string) {
  return fileName(name).normalize('NFKC').toLowerCase();
}

export function fileFormat(name: string, format: BotFormat) {
  if (!formats.has(format) || !fileName(name).toLowerCase().endsWith('.' + format))
    throw new Error('成果文件名与格式不符');
}

function validateRows(value: unknown): (string | number)[][] {
  if (!Array.isArray(value) || !value.length || value.length > rowLimit)
    throw new Error('表格行数无效');
  let units = 0;
  return Array.from(value, (row: unknown) => {
    if (!Array.isArray(row) || !row.length || row.length > columnLimit)
      throw new Error('表格列数无效');
    return Array.from(row, (cell: unknown) => {
      if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
      if (typeof cell !== 'string' || cell.length > 2048 || invalidText.test(cell))
        throw new Error('表格单元格无效');
      units += cell.length;
      if (units > botSourceLimit) throw new Error('成果内容过长');
      return cell;
    });
  });
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const field = /(?:"((?:""|[^"])*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y;
  do {
    const match = field.exec(text);
    if (!match) throw new Error('CSV 内容无效');
    const [, quoted, plain, delimiter] = match;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (row.length > columnLimit) throw new Error('表格列数无效');
    if (delimiter !== ',') {
      rows.push(row);
      if (rows.length > rowLimit) throw new Error('表格行数无效');
      row = [];
    }
    if (delimiter !== ',' && field.lastIndex === text.length) break;
  } while (field.lastIndex <= text.length);
  return rows;
}

function csv(rows: (string | number)[][]): string {
  const lines = rows.map(row => row.map(value => {
    if (typeof value === 'number') return String(value);
    const normalized = value.normalize('NFKC').replace(/^[\s\p{Cf}]+/u, '');
    const numeric = /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(normalized.trimEnd());
    if ((/^[=+@-]/.test(normalized) && !numeric) || /^[\t\r\n]/.test(value))
      throw new Error('CSV 单元格包含公式');
    return '"' + value.replaceAll('"', '""') + '"';
  }).join(','));
  return lines.join('\r\n') + '\r\n';
}

export function validateBotContent(input: BotContent): BotContent {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('成果内容无效');
  const { format, text, rows } = input;
  const name = fileName(input.name);
  fileFormat(name, format);
  let content: BotContent;
  if (format === 'xlsx' || format === 'csv' && rows !== undefined) {
    if (text !== undefined) throw new Error('成果内容格式无效');
    content = { name, format, rows: validateRows(rows) };
  } else {
    if (rows !== undefined || typeof text !== 'string' || !text.trim() ||
      text.length > botSourceLimit || invalidText.test(text))
      throw new Error('成果文本无效');
    content = { name, format, text };
  }
  if (Buffer.byteLength(JSON.stringify(content)) > botSourceLimit) throw new Error('成果内容过长');
  return content;
}

const htmlTags = new Set(('main article aside section header footer nav div span ' +
  'h1 h2 h3 h4 h5 h6 p blockquote pre code strong em b i small mark sup sub kbd s ' +
  'ul ol li dl dt dd figure figcaption table caption thead tbody tfoot tr th td ' +
  'details summary time hr br').split(' '));
const voidTags = new Set(['hr', 'br']);
const classes = new Set(['card', 'grid', 'muted', 'badge', 'accent']);
const htmlPolicy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function staticAttributes(tag: string, rest: string): string {
  const attributes: string[] = [];
  const seen = new Set<string>();
  while (rest.trim()) {
    const match = /^\s+(class|colspan|rowspan|scope)\s*=\s*(["'])(.*?)\2/i.exec(rest);
    if (!match) throw new Error('HTML 包含无效属性');
    const attribute = match[1].toLowerCase();
    const value = match[3].trim();
    if (seen.has(attribute)) throw new Error('HTML 包含重复属性');
    seen.add(attribute);
    if (attribute === 'class') {
      if (!value.split(/\s+/).every(name => classes.has(name)))
        throw new Error('HTML 包含无效样式');
      attributes.push(' class="' + value.split(/\s+/).join(' ') + '"');
    } else {
      const span = /^(?:[1-9]|[1-5]\d|6[0-4])$/.test(value);
      const allowed = attribute === 'scope' ? tag === 'th' && (value === 'row' || value === 'col') :
        (tag === 'th' || tag === 'td') && span;
      if (!allowed) throw new Error('HTML 表格属性无效');
      attributes.push(' ' + attribute + '="' + value + '"');
    }
    rest = rest.slice(match[0].length);
  }
  return attributes.join('');
}

function html(fragment: string): string {
  const pattern = /<([^<>]*)>|([^<]+)/gy;
  const stack: string[] = [];
  const pieces: string[] = [];
  while (pattern.lastIndex < fragment.length) {
    const token = pattern.exec(fragment);
    if (!token) throw new Error('HTML 标签无效');
    if (token[2] !== undefined) {
      pieces.push(token[2]);
      continue;
    }
    const tag = /^(\/?)([a-z][a-z0-9]*)([\s\S]*)$/i.exec(token[1]);
    if (!tag) throw new Error('HTML 标签无效');
    const [, closing, rawTag, rest] = tag;
    const name = rawTag.toLowerCase();
    if (!htmlTags.has(name)) throw new Error('HTML 包含不支持的标签');
    if (closing) {
      if (rest.trim() || stack.pop() !== name) throw new Error('HTML 标签未配对');
      pieces.push('</' + name + '>');
      continue;
    }
    const isVoid = voidTags.has(name);
    pieces.push('<' + name + staticAttributes(name, isVoid ? rest.replace(/\/\s*$/, '') : rest) + '>');
    if (!isVoid) stack.push(name);
    if (stack.length > 32 || pieces.length > 5000) throw new Error('HTML 内容过于复杂');
  }
  if (stack.length) throw new Error('HTML 标签未配对');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' + htmlPolicy + '">' +
    '<style>' +
    ':root{color-scheme:light;font:16px/1.65 system-ui,sans-serif;color:#16283a;background:#f5f7fa}' +
    'body{box-sizing:border-box;max-width:880px;margin:0 auto;padding:clamp(18px,4vw,44px)}' +
    'h1,h2,h3{line-height:1.24;margin:0.5em 0}h1{font-size:clamp(27px,5vw,46px)}' +
    'p,ul,ol,pre,table,details{margin:0.7em 0 1em}pre,table{display:block;overflow:auto}' +
    'th,td{padding:7px 12px;border-bottom:1px solid #dce3ec;text-align:left}th{white-space:nowrap}' +
    '.card{background:white;border:1px solid #dce3ec;border-radius:14px;padding:18px;margin:0 0 14px}' +
    '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:12px}' +
    '.muted{color:#4f6276}.badge{background:#dff4ee;color:#185c4d;border-radius:100px;padding:2px 9px}' +
    '.accent{color:#176857}blockquote{border-left:4px solid #83bbac;padding-left:16px;margin-left:0}' +
    '</style></head><body>' + pieces.join('') + '</body></html>';
}

const xml = (value: string) => value.replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch] ?? ch);
const xmlStart = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const officeRelations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';

function columnName(index: number): string {
  const offset = Math.floor(index / 26);
  const letter = String.fromCharCode(65 + index % 26);
  return offset ? String.fromCharCode(64 + offset) + letter : letter;
}

function xlsx(rows: (string | number)[][]): Buffer {
  const data = rows.map((row, rowIndex) => {
    const line = rowIndex + 1;
    const cells = row.map((value, index) => {
      const address = columnName(index) + line;
      if (typeof value === 'number') return '<c r="' + address + '"><v>' + value + '</v></c>';
      // Office treats _xHHHH_ as escapes in inline strings. Preserve literal underscores.
      const literal = xml(value.replace(/_x[0-9a-f]{4}_/gi, match => '_x005F_' + match.slice(1))).replaceAll('\r', '&#13;');
      return '<c r="' + address + '" t="inlineStr"><is><t xml:space="preserve">' + literal + '</t></is></c>';
    });
    return '<row r="' + line + '">' + cells.join('') + '</row>';
  }).join('');
  const files = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>',
    '_rels/.rels': '<Relationships xmlns="' + packageRelations + '"><Relationship Id="rId1" Type="' +
      officeRelations + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns="' + sheetNamespace + '" xmlns:r="' + officeRelations +
      '"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="' + packageRelations + '"><Relationship Id="rId1" Type="' +
      officeRelations + '/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="' + sheetNamespace + '"><sheetData>' + data +
      '</sheetData></worksheet>',
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, content]) =>
    [name, Buffer.from(xmlStart + content)])), { mtime: new Date(2020, 0, 1) }));
}

export function renderBotContent(content: BotContent): Buffer {
  const { format, rows, text } = content;
  if (format === 'xlsx') return xlsx(rows!);
  if (format === 'csv') return Buffer.from('\ufeff' + csv(rows ?? validateRows(csvRows(text!.replace(/^\ufeff/, '')))));
  if (format === 'html') return Buffer.from(html(text!));
  if (format === 'md') marked.walkTokens(marked.lexer(text!), token => {
    if (token.type === 'html' || token.type === 'image' ||
      token.type === 'link' && typeof token.href === 'string' && !/^https?:\/\//i.test(token.href))
      throw new Error('Markdown 包含不支持的链接或嵌入内容');
  });
  return Buffer.from(text!);
}

export function validateReferenceText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || text.length > botSourceLimit ||
    Buffer.byteLength(text) > botSourceLimit || invalidText.test(text))
    throw new Error('参考资料必须是 64 KB 以内的纯文本');
  return text;
}
