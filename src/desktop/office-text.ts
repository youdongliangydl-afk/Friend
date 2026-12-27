/** Plain-text extraction from the small, streamable parts of OOXML packages. */
import { posix } from 'node:path';
import { strFromU8, unzipSync, type Unzipped } from 'fflate';

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
/** Column gaps are kept exact up to the preview's 64-column window; wider jumps stay bounded. */
const MAX_COLUMN_GAP = 64;

function decodeXml(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (match, hex, dec, name) => {
    if (hex || dec) {
      try {
        return String.fromCodePoint(parseInt(hex ?? dec, hex ? 16 : 10));
      } catch {
        return match;
      }
    }
    switch (String(name).toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return match;
    }
  });
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const length = tag.length;
  let index = 1;
  while (index < length && !/[\s/>]/.test(tag[index])) index++;
  while (index < length) {
    while (index < length && /\s/.test(tag[index])) index++;
    if (index >= length || tag[index] === '>' || tag[index] === '/') break;
    const nameStart = index;
    while (index < length && !/[\s=/>]/.test(tag[index])) index++;
    const name = tag.slice(nameStart, index);
    while (index < length && /\s/.test(tag[index])) index++;
    if (!name) {
      index++;
      continue;
    }
    if (tag[index] !== '=') continue;
    index++;
    while (index < length && /\s/.test(tag[index])) index++;
    if (index >= length) break;
    const quote = tag[index];
    if (quote === '"' || quote === "'") {
      const close = tag.indexOf(quote, index + 1);
      if (close < 0) break;
      out[name] = decodeXml(tag.slice(index + 1, close));
      index = close + 1;
    } else {
      const valueStart = index;
      while (index < length && !/[\s>]/.test(tag[index])) index++;
      out[name] = decodeXml(tag.slice(valueStart, index));
    }
  }
  return out;
}

function elementTags(xml: string, localName: string): string[] {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) break;
    const end = xml.indexOf('>', start + 1);
    if (end < 0) throw new Error('无法读取这份 Office 文档');
    const tag = xml.slice(start, end + 1);
    cursor = end + 1;
    if (/^<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)(?=[\s/>])/.exec(tag)?.[1] === localName) out.push(tag);
  }
  return out;
}

type XmlBlock = { start: number; end: number; tag: string; body: string };

/** Find complete elements by local name with linear cursor-advancing scans (no lazy regexes). */
function* eachBlock(xml: string, localName: string, includeEmpty = false): Generator<XmlBlock> {
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) break;
    const end = xml.indexOf('>', start + 1);
    if (end < 0) throw new Error('无法读取这份 Office 文档');
    const tag = xml.slice(start, end + 1);
    cursor = end + 1;
    const name = /^<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)(?=[\s/>])/.exec(tag)?.[1];
    if (name !== localName) continue;
    if (tag.endsWith('/>')) {
      if (includeEmpty) yield { start, end: cursor, tag, body: '' };
      continue;
    }
    const close = `</${/^<([A-Za-z_][\w.-]*:)?/.exec(tag)?.[1] ?? ''}${localName}>`;
    const closeAt = xml.indexOf(close, cursor);
    if (closeAt < 0) throw new Error('无法读取这份 Office 文档');
    yield { start, end: closeAt + close.length, tag, body: xml.slice(cursor, closeAt) };
    cursor = closeAt + close.length;
  }
}

function blocks(xml: string, localName: string): XmlBlock[] {
  return [...eachBlock(xml, localName)];
}

function withoutBlocks(xml: string, localName: string) {
  let out = '';
  let cursor = 0;
  for (const block of blocks(xml, localName)) {
    out += xml.slice(cursor, block.start);
    cursor = block.end;
  }
  return out + xml.slice(cursor);
}

function readZip(bytes: Uint8Array, accept: (name: string) => boolean, strict = false): Unzipped {
  const entries = new Map<string, number>();
  let total = 0;
  try {
    const files = unzipSync(bytes, {
      filter(info) {
        if (!accept(info.name)) return false;
        if (strict) {
          if (entries.size >= 1024 || entries.has(info.name)) throw new Error('Office 文档目录无效');
          entries.set(info.name, info.originalSize);
        }
        if (info.compression !== 0 && info.compression !== 8) throw new Error('Office 文档压缩格式不支持');
        // Stored entries are sliced by compressed size, not by the claimed uncompressed size.
        const size = info.compression === 0 ? info.size : info.originalSize;
        if (size > MAX_ENTRY_BYTES) throw new Error('Office 文档内容过大');
        total += size;
        if (total > MAX_TOTAL_BYTES) throw new Error('Office 文档内容过大');
        return true;
      },
    });
    let actual = 0;
    for (const [name, value] of Object.entries(files)) {
      if (strict && value.byteLength !== entries.get(name)) throw new Error('Office 文档目录无效');
      actual += value.byteLength;
      if (actual > MAX_TOTAL_BYTES) throw new Error('Office 文档内容过大');
    }
    return files;
  } catch (error) {
    if (error instanceof Error && error.message === 'Office 文档内容过大')
      throw new Error('文档内容过大，无法提取文本');
    throw new Error('无法读取这份 Office 文档');
  }
}

function readXml(files: Unzipped, name: string): string | undefined {
  const data = files[name];
  return data ? strFromU8(data) : undefined;
}

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const CHART_NOTE =
  '注：图表仅提取文档内缓存的标题、系列与数值；不访问外部数据源，不含图表样式、图片或未缓存的计算结果。';

function chartCacheValues(fragment: string): string[] {
  const levels = blocks(fragment, 'lvl');
  const scope = levels.length ? levels[levels.length - 1].body : fragment;
  return blocks(scope, 'pt')
    .map((point) => {
      const value = blocks(point.body, 'v')[0];
      return value ? decodeXml(value.body).trim() : '';
    })
    .filter((value) => value !== '');
}

function chartLabel(fragment: string): string {
  if (blocks(fragment, 'rich').length) {
    const paragraphs = blocks(fragment, 'p')
      .map((paragraph) =>
        blocks(paragraph.body, 't')
          .map((run) => decodeXml(run.body))
          .join(''),
      )
      .filter((paragraph) => paragraph.length > 0);
    if (paragraphs.length) return paragraphs.join(' ');
  }
  const cached = chartCacheValues(fragment);
  if (cached.length) return cached.join(' ');
  return blocks(fragment, 'v')
    .map((value) => decodeXml(value.body).trim())
    .filter(Boolean)
    .join(' ');
}

type ChartSeriesData = { name: string; categories: string[]; values: string[] };

function chartSeriesData(xml: string): ChartSeriesData[] {
  return blocks(xml, 'ser').map((series) => {
    const name = blocks(series.body, 'tx')[0];
    const cat = blocks(series.body, 'cat')[0];
    const xVal = blocks(series.body, 'xVal')[0];
    const value = blocks(series.body, 'val')[0] ?? blocks(series.body, 'yVal')[0];
    return {
      name: name ? chartLabel(name.body) : '',
      categories: cat ? chartCacheValues(cat.body) : xVal ? chartCacheValues(xVal.body) : [],
      values: value ? chartCacheValues(value.body) : [],
    };
  });
}

function chartSeriesLine(series: ChartSeriesData, index: number): string {
  const label = series.name ? `系列「${series.name}」` : `系列 ${index + 1}`;
  if (!series.values.length) {
    if (!series.categories.length) return `${label}：（无缓存数据）`;
    return `${label}：${series.categories.join('、')}（无缓存数值）`;
  }
  const pairs = series.values.map((value, at) =>
    series.categories[at] !== undefined ? `${series.categories[at]}=${value}` : value,
  );
  return `${label}：${pairs.join('；')}`;
}

function chartContent(xml: string): { title: string; series: ChartSeriesData[] } | undefined {
  const chart = blocks(xml, 'chart')[0];
  if (!chart) return undefined;
  const plotArea = blocks(chart.body, 'plotArea')[0];
  const title = blocks(chart.body, 'title').find((block) => !plotArea || block.end <= plotArea.start);
  const titleText = title ? chartLabel(title.body) : '';
  const series = chartSeriesData(chart.body);
  if (!titleText && !series.length) return undefined;
  return { title: titleText, series };
}

function chartSections(files: Unzipped, pattern: RegExp): string[] {
  const sections: string[] = [];
  const paths = Object.keys(files)
    .filter((path) => pattern.test(path))
    .sort((left, right) => partOrder(left) - partOrder(right) || left.localeCompare(right));
  for (const path of paths) {
    const content = chartContent(readXml(files, path) ?? '');
    if (!content) continue;
    const lines = [`--- 图表 ${sections.length + 1}${content.title ? `：${content.title}` : ''} ---`];
    content.series.forEach((series, index) => lines.push(chartSeriesLine(series, index)));
    lines.push(CHART_NOTE);
    sections.push(normalize(lines.join('\n')));
  }
  return sections;
}

function relationItems(xml: string | undefined): { id: string; target: string; type: string }[] {
  if (!xml) return [];
  const out: { id: string; target: string; type: string }[] = [];
  for (const tag of elementTags(xml, 'Relationship')) {
    const attr = attributes(tag);
    if (attr.Id && attr.Target) out.push({ id: attr.Id, target: attr.Target, type: attr.Type ?? '' });
  }
  return out;
}

function relations(xml: string | undefined): Map<string, string> {
  return new Map(relationItems(xml).map((relation) => [relation.id, relation.target]));
}

function resolvePart(base: string, target: string) {
  if (target.startsWith('/')) return target.slice(1);
  return posix.normalize(posix.join(base, target)).replace(/^\.\//, '');
}

function textRuns(fragment: string) {
  const withoutPhonetic = withoutBlocks(fragment, 'rPh');
  return blocks(withoutPhonetic, 't')
    .map((block) => decodeXml(block.body))
    .join('');
}

function docxXmlText(xml: string): string {
  let raw = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) break;
    const end = xml.indexOf('>', start + 1);
    if (end < 0) throw new Error('无法读取这份 Word 文档');
    const tag = xml.slice(start, end + 1);
    cursor = end + 1;
    if (/^<w:t(?=[\s/>])/.test(tag)) {
      if (tag.endsWith('/>')) continue;
      const close = xml.indexOf('</w:t>', cursor);
      if (close < 0) throw new Error('无法读取这份 Word 文档');
      raw += decodeXml(xml.slice(cursor, close));
      cursor = close + '</w:t>'.length;
    } else if (/^<w:tab(?=[\s/>])/.test(tag)) raw += '\t';
    else if (/^<w:(?:br|cr)(?=[\s/>])/.test(tag)) raw += '\n';
    else if (tag === '</w:p>' || tag === '</w:tr>') raw += '\n';
    else if (tag === '</w:tc>') raw += '\t';
  }
  return normalize(raw.replace(/\n\t/g, '\t'));
}

function partOrder(path: string) {
  return Number(path.match(/(\d+)\.xml$/)?.[1] ?? 0);
}

function docxOrderedParts(files: Unzipped): { headers: string[]; footers: string[] } {
  const headers: string[] = [];
  const footers: string[] = [];
  const seen = new Set<string>();
  for (const relation of relationItems(readXml(files, 'word/_rels/document.xml.rels'))) {
    const path = resolvePart('word', relation.target);
    if (!files[path] || seen.has(path)) continue;
    if (/\/header$/.test(relation.type) || /^word\/(?:[^/]+\/)?header[^/]*\.xml$/.test(path))
      headers.push(path);
    else if (/\/footer$/.test(relation.type) || /^word\/(?:[^/]+\/)?footer[^/]*\.xml$/.test(path))
      footers.push(path);
    else continue;
    seen.add(path);
  }
  const leftovers = Object.keys(files)
    .filter(
      (path) =>
        !seen.has(path) &&
        (/^word\/(?:[^/]+\/)?header[^/]*\.xml$/.test(path) ||
          /^word\/(?:[^/]+\/)?footer[^/]*\.xml$/.test(path)),
    )
    .sort((a, b) => partOrder(a) - partOrder(b) || a.localeCompare(b));
  for (const path of leftovers) {
    if (/\/header[^/]*\.xml$/.test(path)) headers.push(path);
    else footers.push(path);
  }
  return { headers, footers };
}

function docxNoteTexts(xml: string | undefined, localName: 'footnote' | 'endnote'): string[] {
  if (!xml) return [];
  const out: string[] = [];
  for (const block of blocks(xml, localName)) {
    const attr = attributes(block.tag);
    const kind = attr['w:type'] ?? attr.type ?? '';
    if (/separator/i.test(kind) || attr['w:id'] === '-1' || attr['w:id'] === '0') continue;
    const text = docxXmlText(block.body);
    if (text) out.push(text);
  }
  return out;
}

function docxExtraction(bytes: Uint8Array) {
  const files = readZip(
    bytes,
    (name) =>
      name === 'word/document.xml' ||
      name === 'word/_rels/document.xml.rels' ||
      /^word\/(?:[^/]+\/)?(?:header|footer)[^/]*\.xml$/.test(name) ||
      name === 'word/footnotes.xml' ||
      name === 'word/endnotes.xml' ||
      /^word\/charts\/chart\d+\.xml$/.test(name),
  );
  const xml = readXml(files, 'word/document.xml');
  if (!xml) throw new Error('无法读取这份 Word 文档');
  const tableCount = (xml.match(/<w:tbl(?=[\s>])/g) ?? []).length;
  const paragraphCount = (xml.match(/<w:p(?=[\s>])/g) ?? []).length;
  const parts: string[] = [];
  const { headers, footers } = docxOrderedParts(files);
  const addParts = (paths: string[], title: string) => {
    const texts = paths
      .map((path) => docxXmlText(readXml(files, path) ?? ''))
      .filter((value) => value.length > 0);
    if (!texts.length) return;
    if (texts.length === 1) {
      parts.push(`--- ${title} ---\n${texts[0]}`);
      return;
    }
    parts.push(...texts.map((text, index) => `--- ${title} ${index + 1} ---\n${text}`));
  };
  addParts(headers, '页眉');
  const body = docxXmlText(xml);
  if (body) parts.push(body);
  addParts(footers, '页脚');
  const footnotes = docxNoteTexts(readXml(files, 'word/footnotes.xml'), 'footnote');
  if (footnotes.length) parts.push(`--- 脚注 ---\n${footnotes.join('\n')}`);
  const endnotes = docxNoteTexts(readXml(files, 'word/endnotes.xml'), 'endnote');
  if (endnotes.length) parts.push(`--- 尾注 ---\n${endnotes.join('\n')}`);
  parts.push(...chartSections(files, /^word\/charts\/chart\d+\.xml$/));
  const text = normalize(parts.join('\n\n'));
  if (!text) throw new Error('Word 文档没有可提取的文本');
  return {
    text,
    label: `Word 文本 · ${paragraphCount} 段${tableCount ? ` · ${tableCount} 个表格` : ''}`,
  };
}

function sharedStrings(xml: string | undefined, includeEmpty: boolean) {
  const strings: string[] = [];
  // An empty shared string occupies an index just like a nonempty one.
  for (const block of eachBlock(xml ?? '', 'si', includeEmpty)) strings.push(textRuns(block.body));
  return strings;
}

function colIndex(letters: string) {
  let value = 0;
  for (const letter of letters.toUpperCase()) value = value * 26 + letter.charCodeAt(0) - 64;
  if (value < 1 || value > 16_384) throw new Error('Excel 文档列引用无效');
  return value - 1;
}

type CellFormatKind = 'date' | 'time' | 'datetime';

const BUILTIN_DATE_FORMATS: Record<number, CellFormatKind> = {
  14: 'date',
  15: 'date',
  16: 'date',
  17: 'date',
  18: 'time',
  19: 'time',
  20: 'time',
  21: 'time',
  22: 'datetime',
  27: 'date',
  28: 'date',
  29: 'date',
  30: 'date',
  31: 'date',
  32: 'date',
  33: 'date',
  34: 'date',
  35: 'date',
  36: 'date',
  45: 'time',
  46: 'time',
  47: 'time',
  50: 'date',
  51: 'date',
  52: 'date',
  53: 'time',
  54: 'time',
  55: 'time',
  56: 'datetime',
  57: 'datetime',
  58: 'datetime',
};

function formatKindFromCode(code: string): CellFormatKind | undefined {
  const cleaned = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[_*].?/g, '');
  if (!/[ymdhs]/i.test(cleaned)) return undefined;
  const hasDate = /[yd]/i.test(cleaned);
  const hasTime = /[hs]/i.test(cleaned);
  if (hasDate && hasTime) return 'datetime';
  if (hasTime) return 'time';
  return 'date';
}

/** Map cell style index (`c/@s`) to an explicit date/time format, if any. */
function cellDateFormats(xml: string | undefined): (CellFormatKind | undefined)[] {
  if (!xml) return [];
  const custom = new Map<number, CellFormatKind | undefined>();
  for (const tag of elementTags(xml, 'numFmt')) {
    const attr = attributes(tag);
    const id = Number(attr.numFmtId);
    if (Number.isInteger(id) && attr.formatCode !== undefined)
      custom.set(id, formatKindFromCode(attr.formatCode));
  }
  const cellXfs = blocks(xml, 'cellXfs')[0];
  if (!cellXfs) return [];
  return elementTags(cellXfs.body, 'xf').map((tag) => {
    const id = Number(attributes(tag).numFmtId ?? '0');
    if (!Number.isInteger(id)) return undefined;
    return custom.has(id) ? custom.get(id) : BUILTIN_DATE_FORMATS[id];
  });
}

function excelSerialText(serial: number, kind: CellFormatKind, date1904: boolean): string | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_466) return undefined;
  const whole = Math.floor(serial);
  let seconds = Math.round((serial - whole) * 86_400);
  let day = whole;
  if (seconds >= 86_400) {
    day += 1;
    seconds = 0;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  const timeText = `${pad(Math.floor(seconds / 3_600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  if (kind === 'time') return timeText;
  let dateText: string;
  if (!date1904 && day === 60) {
    // Excel's fictitious 1900-02-29 stays explicit instead of shifting to March.
    dateText = '1900-02-29';
  } else {
    const base = date1904 ? Date.UTC(1904, 0, 1) : day < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
    const date = new Date(base + day * 86_400_000);
    dateText = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  }
  return kind === 'date' ? dateText : `${dateText} ${timeText}`;
}

type WorkbookWarning = (reason: string) => void;

function* worksheetData(
  xml: string,
  shared: string[],
  dateFormats: (CellFormatKind | undefined)[],
  date1904: boolean,
  warn?: WorkbookWarning,
) {
  for (const row of eachBlock(xml, 'row', !!warn)) {
    const cells: { index: number; text: string; ref?: string }[] = [];
    let next = 0;
    for (const cell of eachBlock(row.body, 'c', !!warn)) {
      if (warn && cells.length >= 16_384) throw new Error('Excel 文档列数过多');
      const attr = attributes(cell.tag);
      const type = attr.t ?? '';
      const values = blocks(cell.body, 'v');
      const valueBlock = values[0];
      const formulaBlock = blocks(cell.body, 'f')[0];
      const formulaTag = formulaBlock?.tag ?? elementTags(cell.body, 'f')[0];
      const rawValue = valueBlock?.body;
      const formulaText = formulaBlock ? decodeXml(formulaBlock.body).trim() : '';
      let text = '';
      if (type === 's') {
        const valid = !warn || (/^\d+$/u.test(rawValue ?? '') && shared[Number(rawValue)] !== undefined);
        if (!valid) warn?.('共享文本引用缺失或无效。');
        text = valid ? shared[Number(rawValue)] ?? '' : '';
      } else if (type === 'inlineStr') text = textRuns(cell.body);
      else if (type === 'b') {
        if (rawValue === '1') text = 'TRUE';
        else if (rawValue === '0') text = 'FALSE';
        else text = rawValue !== undefined ? decodeXml(rawValue) : '';
      } else {
        const trimmed = rawValue !== undefined ? decodeXml(rawValue).trim() : '';
        const styleIndex = attr.s !== undefined && /^\d+$/.test(attr.s) ? Number(attr.s) : -1;
        const formatKind = styleIndex >= 0 ? dateFormats[styleIndex] : undefined;
        const numeric = trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed);
        if (formatKind && numeric) text = excelSerialText(Number(trimmed), formatKind, date1904) ?? trimmed;
        else if (trimmed !== '') text = trimmed;
      }
      if (warn) {
        if (formulaTag) warn(text ? '公式仅显示归档缓存，未重新计算。' : '公式无缓存结果，未重新计算。');
        if (values.length > 1 || !['', 'n', 'b', 'd', 's', 'str', 'inlineStr'].includes(type) ||
            (type === 'inlineStr' && (values.length || !elementTags(cell.body, 'is').length)) ||
            (type === 'b' && !/^[01]$/u.test(rawValue ?? '')) ||
            ((type === 'n' || !type) && rawValue && !Number.isFinite(Number(rawValue))))
          warn('部分单元格有错误或类型无法解析。');
      }
      // Cached formula results are real cell values; missing/empty results are marked instead of guessed.
      if (text === '' && formulaTag) {
        if (formulaText) text = `=${formulaText}（无缓存结果）`;
        else
          text =
            attributes(formulaTag).t === 'shared'
              ? '=（共享公式，无缓存结果）'
              : '=（公式缺少表达式，无缓存结果）';
      }
      const column = attr.r?.match(/^[A-Za-z]+/)?.[0];
      const index = column ? colIndex(column) : next;
      next = index + 1;
      cells.push({ index, text, ref: attr.r });
    }
    cells.sort((left, right) => left.index - right.index);
    yield { tag: row.tag, cells };
  }
}

function worksheetRows(
  xml: string,
  shared: string[],
  dateFormats: (CellFormatKind | undefined)[],
  date1904: boolean,
): string[] {
  const lines: string[] = [];
  for (const { cells } of worksheetData(xml, shared, dateFormats, date1904)) {
    let line = '';
    let previous = -1;
    for (const cell of cells) {
      // Between cells the tab count includes the separator; before the first cell it is the leading offset.
      const gap = Math.min(Math.max(0, previous >= 0 ? cell.index - previous : cell.index), MAX_COLUMN_GAP);
      if (gap) line += '\t'.repeat(gap);
      line += cell.text;
      previous = cell.index;
    }
    if (line.trim()) lines.push(line);
  }
  return lines;
}

/** Worksheet targets are usually relative to `xl/`; tolerate package-root paths as well. */
function resolveWorkbookTarget(files: Unzipped, target: string): string | undefined {
  const resolved = resolvePart('xl', target);
  if (files[resolved]) return resolved;
  if (target.startsWith('xl/worksheets/') && posix.normalize(target) === target && files[target])
    return target;
  return undefined;
}

// Plain-text attachments tolerate partial XML. Before offering physical coordinates,
// require a single balanced root and bound the number and nesting of parsed tags.
function checkedXml(files: Unzipped, path: string, root: string, strict: boolean) {
  const xml = readXml(files, path);
  if (!strict || xml === undefined) return xml;
  const invalid = new Error('Excel 文档结构不完整');
  const stack: string[] = [];
  let seen = false, count = 0, data = 0;
  if (/[\0\ufffd]/u.test(xml)) throw invalid;
  for (let cursor = 0; cursor < xml.length;) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) break;
    const end = xml.indexOf('>', start + 1);
    if (end < 0 || end - start > 65_536 || ++count > 500_000 || stack.length > 128) throw invalid;
    const tag = xml.slice(start, end + 1);
    cursor = end + 1;
    if (count === 1 && /^<\?xml\s/u.test(tag)) continue;
    const match = /^<(\/?)([\w:.-]+)(?=[\s/>])/u.exec(tag);
    if (!match) throw invalid;
    const [, closing, name] = match;
    if (closing) {
      if (stack.pop() !== name) throw invalid;
      continue;
    }
    const local = name.split(':').at(-1);
    if (!stack.length) {
      if (seen || local !== root) throw invalid;
      seen = true;
    }
    if (root === 'worksheet') {
      const parent = stack.at(-1)?.split(':').at(-1);
      if ((local === 'sheetData' && (++data > 1 || parent !== 'worksheet')) ||
          (local === 'row' && parent !== 'sheetData') || (local === 'c' && parent !== 'row')) throw invalid;
    }
    if (!tag.endsWith('/>')) stack.push(name);
  }
  if (!seen || stack.length || (root === 'worksheet' && !data)) throw invalid;
  return xml;
}

function workbookParts(bytes: Uint8Array, warn?: WorkbookWarning) {
  const files = readZip(
    bytes,
    (name) =>
      name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/styles.xml' ||
      /^xl\/worksheets\/[^/]+\.xml$/.test(name) ||
      /^xl\/charts\/chart\d+\.xml$/.test(name),
    !!warn,
  );
  const part = (path: string, root: string) => checkedXml(files, path, root, !!warn);
  const workbook = part('xl/workbook.xml', 'workbook');
  if (!workbook) throw new Error('无法读取这份 Excel 文档');
  const shared = sharedStrings(part('xl/sharedStrings.xml', 'sst'), !!warn);
  const dateFormats = cellDateFormats(part('xl/styles.xml', 'styleSheet'));
  const workbookPr = attributes(elementTags(workbook, 'workbookPr')[0] ?? '');
  const date1904 = workbookPr.date1904 === '1' || workbookPr.date1904?.toLowerCase() === 'true';
  const relXml = part('xl/_rels/workbook.xml.rels', 'Relationships');
  const rels = relations(relXml);
  if (warn && (rels.size !== elementTags(relXml ?? '', 'Relationship').length ||
      /TargetMode\s*=\s*["']External["']/iu.test(relXml ?? '')))
    throw new Error('工作表关联关系不明确');
  const ordered: { name: string; path: string; hidden: boolean }[] = [];
  for (const tag of elementTags(workbook, 'sheet')) {
    const attr = attributes(tag);
    const target = attr['r:id'] ? rels.get(attr['r:id']) : undefined;
    const path = target && resolveWorkbookTarget(files, target);
    if (warn && (!path || !/^xl\/worksheets\/[^/]+\.xml$/u.test(path) || !attr.name?.trim())) {
      warn('部分工作表名称或关联文件缺失。');
      continue;
    }
    if (!path) continue;
    const hidden = /^(?:hidden|veryhidden)$/i.test(attr.state ?? '');
    ordered.push({ name: attr.name || path.replace(/^.*\//, ''), path, hidden });
  }
  if (!ordered.length && !warn) {
    for (const path of Object.keys(files)
      .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name))
      .sort((a, b) => partOrder(a) - partOrder(b) || a.localeCompare(b)))
      ordered.push({ name: path.replace(/^.*\//, ''), path, hidden: false });
  }
  if (!ordered.length) throw new Error('Excel 文档没有可提取的工作表');
  return { files, shared, dateFormats, date1904, ordered };
}

/** Read actual cell boundaries before the attachment view flattens tabs and drops empty rows. */
export function* workbookRows(bytes: Uint8Array, warn: WorkbookWarning) {
  const { files, shared, dateFormats, date1904, ordered } = workbookParts(bytes, warn);
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const { name, path, hidden } of ordered) {
    if (names.has(name.toLowerCase()) || paths.has(path) || name.length > 64)
      throw new Error('工作表名称或引用无效');
    names.add(name.toLowerCase());
    paths.add(path);
    const xml = checkedXml(files, path, 'worksheet', true) ?? '';
    if (hidden || /\bhidden\s*=\s*["'](?:1|true)["']/iu.test(xml)) warn('包含隐藏的工作表、行或列。');
    for (const { tag, cells } of worksheetData(xml, shared, dateFormats, date1904, warn))
      yield { sheet: name, row: attributes(tag).r, cells };
  }
}

function xlsxExtraction(bytes: Uint8Array, preview = false) {
  const { files, shared, dateFormats, date1904, ordered } = workbookParts(bytes);
  let hasText = false;
  let previewRows: string | undefined;
  const sheets = ordered.map(({ name, path, hidden }) => {
    const xml = readXml(files, path) ?? '';
    const rows = worksheetRows(xml, shared, dateFormats, date1904);
    if (rows.length) hasText = true;
    if (preview && !hidden && previewRows===undefined) {
      const head=rows.slice(0,12).join('\n');
      previewRows='首个非隐藏工作表的非空行节选（文本与公式缓存，未重算）' +
        (rows.length>12 || head.length>1200 ? '，已截断' : '') + '\n' + head.slice(0,1200);
    }
    return `--- 工作表：${name}${hidden ? '（隐藏）' : ''} ---\n${rows.join('\n')}`;
  });
  const charts = chartSections(files, /^xl\/charts\/chart\d+\.xml$/);
  if (charts.length) hasText = true;
  if (!hasText) throw new Error('Excel 文档没有可提取的文本');
  return {
    text: normalize([...sheets, ...charts].join('\n\n')),
    label: `Excel 文本 · ${ordered.length} 个工作表`,
    ...(preview && { previewRows:previewRows ?? '没有非隐藏工作表可预览。' }),
  };
}

function pptxInlineText(xml: string): string {
  let raw = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) break;
    const end = xml.indexOf('>', start + 1);
    if (end < 0) throw new Error('无法读取这份 PowerPoint 文档');
    const tag = xml.slice(start, end + 1);
    cursor = end + 1;
    if (/^<a:t(?=[\s/>])/.test(tag)) {
      if (tag.endsWith('/>')) continue;
      const close = xml.indexOf('</a:t>', cursor);
      if (close < 0) throw new Error('无法读取这份 PowerPoint 文档');
      raw += decodeXml(xml.slice(cursor, close));
      cursor = close + '</a:t>'.length;
    } else if (/^<a:tab(?=[\s/>])/.test(tag)) raw += '\t';
    else if (/^<a:(?:br|cr)(?=[\s/>])/.test(tag)) raw += '\n';
    else if (tag === '</a:p>') raw += '\n';
  }
  return raw;
}

function pptxTableText(table: XmlBlock): string {
  const lines: string[] = [];
  for (const row of blocks(table.body, 'tr')) {
    const cells = blocks(row.body, 'tc').map((cell) =>
      pptxInlineText(cell.body)
        .replace(/\s*\n+\s*/g, ' ')
        .trim(),
    );
    const line = cells.join('\t');
    if (line.trim()) lines.push(line);
  }
  return lines.length ? `--- 表格 ---\n${lines.join('\n')}` : '';
}

function pptxText(xml: string) {
  const tables = blocks(xml, 'tbl');
  let raw = '';
  let cursor = 0;
  for (const table of tables) {
    raw += pptxInlineText(xml.slice(cursor, table.start));
    const rendered = pptxTableText(table);
    if (rendered) raw += `\n${rendered}\n`;
    cursor = table.end;
  }
  raw += pptxInlineText(xml.slice(cursor));
  return normalize(raw);
}

function pptxExtraction(bytes: Uint8Array) {
  const files = readZip(
    bytes,
    (name) =>
      name === 'ppt/presentation.xml' ||
      name === 'ppt/_rels/presentation.xml.rels' ||
      /^ppt\/slides\/[^/]+\.xml$/.test(name) ||
      /^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/.test(name) ||
      /^ppt\/notesSlides\/[^/]+\.xml$/.test(name) ||
      /^ppt\/charts\/chart\d+\.xml$/.test(name),
  );
  const presentation = readXml(files, 'ppt/presentation.xml');
  const rels = relations(readXml(files, 'ppt/_rels/presentation.xml.rels'));
  const ordered: string[] = [];
  if (presentation) {
    for (const tag of elementTags(presentation, 'sldId')) {
      const attr = attributes(tag);
      const target = attr['r:id'] ? rels.get(attr['r:id']) : undefined;
      if (!target) continue;
      const path = resolvePart('ppt', target);
      if (files[path]) ordered.push(path);
    }
  }
  if (!ordered.length) {
    ordered.push(
      ...Object.keys(files)
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0])),
    );
  }
  if (!ordered.length) throw new Error('PowerPoint 文档没有可提取的幻灯片');
  let hasText = false;
  const sections = ordered.map((path, index) => {
    const slide = pptxText(readXml(files, path) ?? '');
    const relPath = path.replace(/\/([^/]+)\.xml$/, '/_rels/$1.xml.rels');
    const directory = path.slice(0, path.lastIndexOf('/'));
    const notesRelation = relationItems(readXml(files, relPath)).find((relation) =>
      /\/notesSlide$/.test(relation.type),
    );
    const notesPath = notesRelation ? resolvePart(directory, notesRelation.target) : undefined;
    const notes = notesPath ? pptxText(readXml(files, notesPath) ?? '') : '';
    if (slide || notes) hasText = true;
    return `--- 第 ${index + 1} 页幻灯片 ---\n${slide}${notes ? `\n\n--- 第 ${index + 1} 页备注 ---\n${notes}` : ''}`;
  });
  const charts = chartSections(files, /^ppt\/charts\/chart\d+\.xml$/);
  if (charts.length) hasText = true;
  if (!hasText) throw new Error('PowerPoint 文档没有可提取的文本');
  return {
    text: [...sections, ...charts].join('\n\n'),
    label: `PowerPoint 文本 · ${ordered.length} 张幻灯片`,
  };
}

export function extractOfficeText(extension: string, bytes: Uint8Array, previewRows = false) {
  if (extension === '.docx') return docxExtraction(bytes);
  if (extension === '.xlsx') return xlsxExtraction(bytes,previewRows);
  if (extension === '.pptx') return pptxExtraction(bytes);
  throw new Error('不支持的 Office 文档');
}
