export type MarkdownListItem = {
  text: string;
  children: MarkdownList[];
};

export type MarkdownList = {
  kind: 'list';
  ordered: boolean;
  start?: number;
  items: MarkdownListItem[];
};

export type MarkdownBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'heading'; text: string; level: number }
  | { kind: 'quote'; blocks: MarkdownBlock[] }
  | {
      kind: 'table';
      header: string[];
      rows: string[][];
      alignment: ('left' | 'center' | 'right' | undefined)[];
    }
  | MarkdownList;

// Line-anchored markers keep minus signs (-5), ranges and dates (2024.01.01) as text.
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const LIST_ITEM = /^([ \t]*)(?:(\d{1,9})[.)]|([-*+]))[ \t]+(.*)$/;

export const MAX_QUOTE_DEPTH = 8;
export const MAX_LIST_DEPTH = 16;

type ListFrame = { indent: number; ordered: boolean; list: MarkdownList };

function indentWidth(prefix: string): number {
  let width = 0;
  for (const char of prefix) width += char === '\t' ? 4 - (width % 4) : 1;
  return width;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && /^:?-{3,}:?$/.test(cells[0]) && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function startsTable(lines: string[], index: number): boolean {
  return lines[index].includes('|') && index + 1 < lines.length && isTableDivider(lines[index + 1]);
}

function parseList(lines: string[], startIndex: number): { block: MarkdownList; next: number } {
  const first = LIST_ITEM.exec(lines[startIndex])!;
  const rootIndent = indentWidth(first[1]);
  const root: MarkdownList =
    first[2] === undefined
      ? { kind: 'list', ordered: false, items: [{ text: first[4], children: [] }] }
      : { kind: 'list', ordered: true, start: Number(first[2]), items: [{ text: first[4], children: [] }] };
  const stack: ListFrame[] = [{ indent: rootIndent, ordered: first[2] !== undefined, list: root }];
  let index = startIndex + 1;

  while (index < lines.length) {
    const match = LIST_ITEM.exec(lines[index]);
    if (!match) break;
    const indent = indentWidth(match[1]);
    if (indent < rootIndent) break;
    const ordered = match[2] !== undefined;
    const start = ordered ? Number(match[2]) : undefined;

    while (stack.length > 1 && stack[stack.length - 1].indent > indent) stack.pop();
    let top = stack[stack.length - 1];

    if (top.indent === indent && top.ordered !== ordered) {
      if (stack.length === 1) break;
      stack.pop();
      top = stack[stack.length - 1];
    }

    const item: MarkdownListItem = { text: match[4], children: [] };
    if (top.indent === indent || stack.length >= MAX_LIST_DEPTH) {
      top.list.items.push(item);
    } else {
      const list: MarkdownList = ordered
        ? { kind: 'list', ordered: true, start, items: [item] }
        : { kind: 'list', ordered: false, items: [item] };
      top.list.items[top.list.items.length - 1].children.push(list);
      stack.push({ indent, ordered, list });
    }
    index++;
  }
  return { block: root, next: index };
}

function startsBlock(lines: string[], index: number, depth: number): boolean {
  const line = lines[index];
  return (
    HEADING.test(line) ||
    (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) ||
    LIST_ITEM.test(line) ||
    startsTable(lines, index)
  );
}

export function parseMarkdownBlocks(text: string, depth = 0): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      index++;
      continue;
    }

    if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      const inner: string[] = [];
      while (index < lines.length) {
        const match = QUOTE.exec(lines[index]);
        if (!match) break;
        inner.push(match[1]);
        index++;
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdownBlocks(inner.join('\n'), depth + 1) });
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const { block, next } = parseList(lines, index);
      blocks.push(block);
      index = next;
      continue;
    }

    if (startsTable(lines, index)) {
      const header = splitTableRow(line);
      const alignment = splitTableRow(lines[index + 1]).map((cell) => {
        if (cell.startsWith(':')) return cell.endsWith(':') ? 'center' : 'left';
        return cell.endsWith(':') ? 'right' : undefined;
      });
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const row = lines[index];
        if (
          !row.includes('|') ||
          HEADING.test(row) ||
          (depth < MAX_QUOTE_DEPTH && QUOTE.test(row)) ||
          LIST_ITEM.test(row)
        )
          break;
        rows.push(splitTableRow(row));
        index++;
      }
      blocks.push({ kind: 'table', header, rows, alignment });
      continue;
    }

    const start = index++;
    while (index < lines.length && lines[index].trim() && !startsBlock(lines, index, depth)) index++;
    blocks.push({ kind: 'paragraph', text: lines.slice(start, index).join('\n') });
  }

  return blocks;
}
