/** Coordinates always refer to the frozen file. CSV rows start on physical lines,
 * including embedded line breaks. Structured JSON records keep their opening line. */
export interface SourceRow {
  row: number;
  cells: string[];
  sheet?: string;
  page?: number;
  /** A flat JSON array has field names, not a synthetic first line. */
  fields?: string[];
  /** 1-based JSON record number when records share a physical line. */
  record?: number;
}

export interface SourceRows {
  rows: SourceRow[];
  complete: boolean;
  reason?: string;
}

const maxText = 200_000;
const maxRows = 4096;
const maxColumns = 64;
const maxCells = 40_960;
const maxCell = 8192;
const tooLarge = '原文超出逐行定位范围，未核对完整内容。';

function unavailable(reason: string): SourceRows {
  return { rows: [], complete: false, reason };
}

function success(rows: SourceRow[]): SourceRows {
  return rows.length ? { rows, complete: true } : unavailable('本版没有可定位的文字。');
}

/** Keep the raw values, including quoted delimiters, newlines and escaped quotes.
 * Stop on a malformed field instead of guessing where the next row begins. */
function delimited(text: string, separator: string): SourceRows {
  const rows: SourceRow[] = [];
  const invalid = '表格引号或列数不一致，无法确认原始行。';
  let line = 1, start = 1, count = 0;
  let cells: string[] = [], value = '', quoted = false, closed = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    const newline = char === '\n' || char === '\r';
    if (newline) line++;
    if (quoted) {
      if (char === undefined) return unavailable(invalid);
      if (char === '"') {
        if (text[i + 1] === '"') { value += '"'; i++; }
        else { quoted = false; closed = true; }
      } else {
        value += char;
        if (char === '\r' && text[i + 1] === '\n') value += text[++i];
      }
    } else if (newline || char === undefined || char === separator) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      if (value || closed || cells.length || char === separator) {
        if (cells.length >= maxColumns || ++count > maxCells) return unavailable(tooLarge);
        cells.push(value);
        if (char !== separator) {
          if (rows.length >= maxRows) return unavailable(tooLarge);
          if (rows.length && cells.length !== rows[0].cells.length) return unavailable(invalid);
          rows.push({ row: start, cells });
          cells = [];
        }
      }
      if (newline) start = line;
      closed = false;
      value = '';
    } else if (closed) return unavailable(invalid);
    else if (char === '"') {
      if (value) return unavailable(invalid);
      quoted = true;
    } else value += char;
    if (value.length > maxCell) return unavailable(tooLarge);
  }
  return success(rows);
}

function markdownCells(line: string): string[] {
  const content = line.trim();
  if (!content.includes('|')) return [];
  const cells: string[] = [];
  let value = '';
  for (let i = content.startsWith('|') ? 1 : 0; i < content.length; i++) {
    const char = content[i];
    if (char === '\\' && (content[i + 1] === '|' || content[i + 1] === '\\')) value += content[++i];
    else if (char === '|') {
      cells.push(value.trim());
      value = '';
    } else value += char;
  }
  if (value || !content.endsWith('|')) cells.push(value.trim());
  return cells;
}

/** Only a header and alignment row start a Markdown table. Ignore code fences
 * for calculation, but leave them searchable as lines of ordinary text. */
function linesOfText(text: string, markdown: boolean): SourceRows {
  const lines = text.split(/\r\n|\r|\n/u, maxRows + 2);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > maxRows || lines.some(line => line.length > maxCell)) return unavailable(tooLarge);
  const rows: SourceRow[] = [];
  let fence = '', width = 0, count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (markdown) {
      const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
      }
      const cells = !fence && !marker ? markdownCells(line) : [];
      if (cells.length > maxColumns) return unavailable(tooLarge);
      if (width && line.includes('|') && cells.length !== width)
        return unavailable('Markdown 表格列数不一致，无法逐行核对。');
      if (width && cells.length === width) {
        if ((count += width) > maxCells) return unavailable(tooLarge);
        rows.push({ row: i + 1, cells });
        continue;
      }
      width = 0;
      if (cells.length > 1 && i + 1 < lines.length) {
        const divider = markdownCells(lines[i + 1]);
        if (divider.length === cells.length && divider.every(cell => /^:?-+:?$/u.test(cell))) {
          width = cells.length;
          if ((count += width) > maxCells) return unavailable(tooLarge);
          rows.push({ row: i + 1, cells });
          i++;
          continue;
        }
      }
    }
    if (++count > maxCells) return unavailable(tooLarge);
    rows.push({ row: i + 1, cells: [line] });
  }
  return success(rows);
}

/** Parse only flat, uniform JSON records. Read the literal token for numbers
 * (JSON.parse alone rounds large integers and discards duplicate keys). */
function flatRecords(text: string): SourceRows | undefined {
  const rows: SourceRow[] = [];
  const token = /\s*("(?:[^"\\\x00-\x1f]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:])/uy;
  const fields: string[] = [];
  let line = 1, count = 0;
  function next() {
    const part = token.exec(text);
    if (!part) return;
    line += part[0].match(/\r\n|\r|\n/gu)?.length ?? 0;
    return part[1];
  }
  if (next() !== '[') return;
  do {
    if (next() !== '{') return;
    const row = line;
    const values = new Map<string, string>();
    do {
      const key = next();
      if (!key?.startsWith('"') || next() !== ':') return;
      const name: string = JSON.parse(key);
      const raw = next();
      if (values.has(name) || !raw || !/^["\dtfn-]/u.test(raw)) return;
      if (raw.length > maxCell || name.length > 128 || values.size >= maxColumns || ++count > maxCells)
        return unavailable(tooLarge);
      values.set(name, raw.startsWith('"') ? JSON.parse(raw) : raw);
      const delimiter = next();
      if (delimiter === '}') break;
      if (delimiter !== ',') return;
    } while (true);
    if (!rows.length) fields.push(...values.keys());
    if (values.size !== fields.length || !fields.every(key => values.has(key))) return;
    if (rows.length >= maxRows) return unavailable(tooLarge);
    rows.push({ row, cells: fields.map(key => values.get(key)!), ...(!rows.length && { fields }) });
    const delimiter = next();
    if (delimiter === ']') break;
    if (delimiter !== ',') return;
  } while (true);
  if (text.slice(token.lastIndex).trim()) return;
  rows.forEach((entry, i) => {
    if (entry.row === rows[i - 1]?.row || entry.row === rows[i + 1]?.row) entry.record = i + 1;
  });
  return success(rows);
}

/** No path is opened here. The caller supplies the authorised snapshot text. */
export function sourceRows(path: string, text: string): SourceRows {
  if (typeof text !== 'string' || text.length > maxText) return unavailable(tooLarge);
  if (text.includes('\0')) return unavailable('本版没有有效的文本内容。');
  const source = text.replace(/^\uFEFF/u, '');
  if (/\.csv$/iu.test(path)) return delimited(source, ',');
  if (/\.tsv$/iu.test(path)) return delimited(source, '\t');
  if (/\.json$/iu.test(path)) {
    try {
      JSON.parse(source);
      const table = flatRecords(source);
      if (table) return table;
    } catch { return unavailable('本版 JSON 格式不完整。'); }
  }
  return linesOfText(source, /\.(?:md|markdown)$/iu.test(path));
}
