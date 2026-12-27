import type { SourceRow } from './delivery-source-rows';

export { sourceRows, type SourceRow, type SourceRows } from './delivery-source-rows';

/** Only the main process can select the authorised, run-bound snapshots.
 * This module has no access to the filesystem, messages or model. */
export interface SourceDocument {
  path: string;
  version: string;
  rows: SourceRow[];
  complete: boolean;
  role: 'source' | 'result';
}

export interface SourceHit extends SourceRow {
  path: string;
  version: string;
  column: number;
}

export type SourceFocus = Pick<SourceHit, 'path' | 'version'> &
  Partial<Pick<SourceHit, 'sheet' | 'page' | 'row' | 'column' | 'record'>>;

export interface SourceCheck {
  /** An implicit total binds the query to a computed column with no written footer. */
  kind: 'detail' | 'source-total' | 'result-total' | 'column-total' | 'implicit-total' | 'possible-total';
  label: string;
  expected: string;
  actual: string;
  expression: string;
  status: 'matched' | 'mismatch' | 'unknown';
  sources: SourceHit[];
  results: SourceHit[];
}

export interface DeliveryTrace {
  status: 'located' | 'matched' | 'mismatch' | 'unknown';
  reason: string;
  hits: SourceHit[];
  checks: SourceCheck[];
}

const limits = {
  documents: 32,
  rows: 20_000,
  cells: 100_000,
  characters: 2_097_152,
  hits: 80,
  comparisons: 320,
  evidenceChars: 400_000,
};

// Keep decimal addition and multiplication exact. Unsupported precision never
// rounds to a match. Percentages, formulas and mixed units are not numbers.
const precision = 8;
const scale = 10n ** BigInt(precision);

function decimal(cell?: string): bigint | undefined {
  if (!cell || cell.length > 64) return;
  const text = cell
    .trim()
    .replaceAll('−', '-')
    .replace(/[０-９．－＋￥]/gu, (char) => char.normalize('NFKC'));
  const match = /^([+-]?)(?:¥\s*)?(\d{1,24}|\d{1,3}(?:,\d{3}){1,7})(?:\.(\d{1,8}))?(?:\s*元)?$/u.exec(text);
  if (!match) return;
  const number = BigInt(match[2].replaceAll(',', '') + (match[3] || '').padEnd(precision, '0'));
  return match[1] === '-' ? -number : number;
}

function display(value: bigint): string {
  const absolute = value < 0 ? -value : value;
  const fraction = String(absolute % scale)
    .padStart(precision, '0')
    .replace(/0+$/u, '');
  return (value < 0 ? '-' : '') + String(absolute / scale) + (fraction ? '.' + fraction : '');
}

/** Literal occurrences only. Consume the complete token before checking its
 * boundaries so 42.5%, 142, IDs and formulas cannot link to a partial 42. */
function* numericMatches(text: string) {
  const pattern = /[+\-＋－−]?(?:[¥￥][ \t]{0,4})?[0-9０-９]+(?:[.,．][0-9０-９]+)*(?:[ \t]{0,4}元)?/gu;
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    if (/^\s*=/u.test(line[0])) continue;
    // Reserve whole date/time spans before looking for a quantity. Absolute
    // offsets still refer to the original text, including full-width digits.
    const reserved = line[0].matchAll(
      /(?<![0-9０-９])(?:[0-9０-９]{4}[-/.][0-9０-９]{1,2}[-/.][0-9０-９]{1,2}|(?:[0-9０-９]{4}年)?[0-9０-９]{1,2}月[0-9０-９]{1,2}[日号]|[0-9０-９]{1,2}[:：][0-9０-９]{2}(?:[:：][0-9０-９]{2})?)(?![0-9０-９])/gu,
    );
    let span = reserved.next().value;
    for (const token of line[0].matchAll(pattern)) {
      while (span && span.index + span[0].length <= token.index) span = reserved.next().value;
      if (span && token.index + token[0].length > span.index) continue;
      const index = line.index + token.index;
      const before = text[index - 1] ?? '',
        after = text[index + token[0].length] ?? '';
      if (/[a-zA-Z0-9_.+\-０-９]/u.test(before) || /[a-zA-Z0-9_%％０-９]/u.test(after)) continue;
      const value = decimal(token[0]);
      if (value !== undefined) yield { index, text: token[0], value };
    }
  }
}

/** String.slice-compatible offsets for display. Never expose bigint to IPC. */
export function numericTokens(text: string): { index: number; text: string }[] {
  const tokens: { index: number; text: string }[] = [];
  if (typeof text !== 'string' || text.length > 200_000) return tokens;
  for (const match of numericMatches(text)) {
    tokens.push({ index: match.index, text: match.text });
    if (tokens.length >= 5000) break;
  }
  return tokens;
}

function contains(cell: string, value: bigint) {
  if (decimal(cell) === value) return true;
  for (const token of numericMatches(cell)) if (token.value === value) return true;
  return false;
}

function hit(doc: SourceDocument, line: SourceRow, column: number): SourceHit {
  return {
    path: doc.path,
    version: doc.version,
    row: line.row,
    column: column + 1,
    cells: line.cells,
    ...(line.record !== undefined && { record: line.record }),
    ...(line.sheet !== undefined && { sheet: line.sheet }),
    ...(line.page !== undefined && { page: line.page }),
  };
}

function sameFile(doc: SourceDocument, focus: SourceFocus) {
  return doc.path === focus.path && doc.version === focus.version;
}

function selected(row: SourceRow, column: number, focus?: SourceFocus) {
  return (
    !focus ||
    ((focus.row === undefined || row.row === focus.row) &&
      (focus.column === undefined || column + 1 === focus.column) &&
      (focus.record === undefined || row.record === focus.record) &&
      (focus.page === undefined || row.page === focus.page) &&
      (focus.sheet === undefined || row.sheet === focus.sheet))
  );
}

/** Cap the *combined* workload, including documents supplied by Office parsers. */
function withinLimits(docs: readonly SourceDocument[]) {
  if (!Array.isArray(docs) || docs.length > limits.documents) return false;
  let rows = 0,
    cells = 0,
    characters = 0;
  const identities = new Set<string>();
  for (const doc of docs) {
    if (
      typeof doc?.path !== 'string' ||
      !doc.path.trim() ||
      doc.path.length > 1024 ||
      typeof doc.version !== 'string' ||
      !doc.version.trim() ||
      doc.version.length > 256 ||
      (doc.role !== 'source' && doc.role !== 'result') ||
      !Array.isArray(doc.rows) ||
      (rows += doc.rows.length) > limits.rows
    )
      return false;
    const identity = JSON.stringify([doc.path, doc.version]);
    if (identities.has(identity)) return false;
    identities.add(identity);
    for (const row of doc.rows as SourceRow[]) {
      if (
        !Number.isSafeInteger(row?.row) ||
        row.row <= 0 ||
        (row.record !== undefined && (!Number.isSafeInteger(row.record) || row.record <= 0)) ||
        (row.page !== undefined && (!Number.isSafeInteger(row.page) || row.page <= 0)) ||
        (row.sheet !== undefined && (typeof row.sheet !== 'string' || row.sheet.length > 128)) ||
        !Array.isArray(row.cells) ||
        row.cells.length > 64 ||
        (cells += row.cells.length) > limits.cells
      )
        return false;
      for (const cell of row.cells) {
        if (typeof cell !== 'string' || cell.length > 8192 || (characters += cell.length) > limits.characters)
          return false;
      }
    }
  }
  return true;
}

// These are column names, never words from a task description or a model's summary.
function field(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (/^(?:id|order[ _-]?id|订单号?|订单编号)$/u.test(name)) return 'id';
  if (/^(?:数量|件数|qty|quantity|count)$/u.test(name)) return 'quantity';
  if (/^(?:单价|price|unit[ _-]?price)$/u.test(name)) return 'price';
  if (/^(?:金额|总金额|小计|amount|total|line[ _-]?total)$/u.test(name)) return 'amount';
  return name;
}

interface Table {
  doc: SourceDocument;
  headers: string[];
  names: string[];
  rows: SourceRow[];
  total?: SourceRow;
}

const totalLabel = /^(?:合计|总计|总合计|总额|总数|grand total|total)$/iu;

function tableOf(doc: SourceDocument): Table | undefined {
  if (doc.complete !== true || !/\.(?:csv|tsv|md|markdown|xlsx|json)$/iu.test(doc.path)) return;
  const rows = doc.rows.filter((row) => row.cells.length > 1);
  if (!rows.length) return;
  if (
    !/\.(?:md|markdown)$/iu.test(doc.path) &&
    doc.rows.some((line) => line.cells.length < 2 && line.cells.some((cell) => cell.trim()))
  )
    return;
  if (
    rows.some(
      (row, i) =>
        i > 0 &&
        row.row <= rows[i - 1].row &&
        !(row.row === rows[i - 1].row && row.record === i + 1 && rows[i - 1].record === i),
    )
  )
    return;
  // A second table, sheet or interleaved prose needs an explicit range. Never
  // splice unrelated rows into a single apparent total.
  if (rows.some((row) => row.sheet !== rows[0].sheet || row.page !== undefined)) return;
  const first = doc.rows.indexOf(rows[0]);
  if (doc.rows.lastIndexOf(rows.at(-1)!) - first + 1 !== rows.length) return;
  if (/\.json$/iu.test(doc.path) && !rows[0].fields) return;
  const headers = rows[0].fields ?? rows.shift()!.cells;
  if (
    !Array.isArray(headers) ||
    headers.length < 2 ||
    headers.length > 64 ||
    headers.some((name) => typeof name !== 'string' || !name.trim() || name.length > 128)
  )
    return;
  const names = headers.map(field);
  if (new Set(names).size !== names.length || rows.some((row) => row.cells.length !== names.length)) return;
  const isTotal = (row: SourceRow) => totalLabel.test(row.cells[0].trim());
  const total = rows.length && isTotal(rows.at(-1)!) ? rows.pop() : undefined;
  if (!rows.length || rows.some((row) => isTotal(row) || /^(?:小计|subtotal)$/iu.test(row.cells[0].trim())))
    return;
  return { doc, headers, names, rows, total };
}

type Column = { source: number; result: number; product?: [number, number] };
type Indexed = Map<string, SourceRow>;

function indexRows(table: Table, key: string): Indexed | undefined {
  const index: Indexed = new Map();
  const column = table.names.indexOf(key);
  for (const row of table.rows) {
    const id = row.cells[column]?.trim();
    if (!id || id.length > 128 || index.has(id)) return;
    index.set(id, row);
  }
  return index;
}

function commonKey(source: Table, result: Table) {
  const keys = source.names.filter((name) => result.names.includes(name));
  const named =
    keys.find((name) => name === 'id') ??
    keys.find((name) => /^(?:sku|code|编号|编码|单号|货号|项目编号|产品编号|流水号)$/u.test(name));
  if (named) return named;
  // An unlabelled numeric sequence cannot distinguish an ID from a quantity.
  return keys.find((name) => {
    const column = source.names.indexOf(name);
    return (
      source.rows.every((row) => decimal(row.cells[column]) === undefined) &&
      result.rows.every((row) => decimal(row.cells[result.names.indexOf(name)]) === undefined)
    );
  });
}

/** A source may contain a directly comparable column, or a quantity and a unit
 * price. Never search arbitrary subsets or choose a formula by the desired sum. */
function columnsFor(source: Table, result: Table, key: string) {
  const columns: Column[] = [];
  for (const [index, name] of result.names.entries()) {
    if (name === key) continue;
    const sourceIndex = source.names.indexOf(name);
    if (sourceIndex >= 0) {
      if (
        source.rows.some((row) => decimal(row.cells[sourceIndex]) !== undefined) ||
        result.rows.some((row) => decimal(row.cells[index]) !== undefined) ||
        ['quantity', 'price', 'amount'].includes(name)
      )
        columns.push({ source: sourceIndex, result: index });
    } else if (name === 'amount') {
      const quantity = source.names.indexOf('quantity'),
        price = source.names.indexOf('price');
      if (quantity >= 0 && price >= 0)
        columns.push({ source: quantity, result: index, product: [quantity, price] });
    }
  }
  return columns;
}

function expectedValue(row: SourceRow, column: Column) {
  const left = decimal(row.cells[column.source]);
  if (left === undefined) return;
  if (!column.product) return { value: left, expression: display(left) };
  const right = decimal(row.cells[column.product[1]]);
  if (right === undefined || (left * right) % scale !== 0n) return;
  const value = (left * right) / scale;
  return { value, expression: display(left) + ' × ' + display(right) + ' = ' + display(value) };
}

function check(
  kind: SourceCheck['kind'],
  label: string,
  expected: bigint,
  actual: bigint,
  expression: string,
  sources: SourceHit[],
  results: SourceHit[],
): SourceCheck {
  return {
    kind,
    label,
    expected: display(expected),
    actual: display(actual),
    expression,
    sources,
    results,
    status: expected === actual ? 'matched' : 'mismatch',
  };
}

function sumExpression(values: bigint[], sum: bigint) {
  return values.map(display).join(' + ') + ' = ' + display(sum);
}

function moneyColumn(name: string, label: string) {
  return ['amount', 'price'].includes(name) || /[¥￥元]|金额|费用|价格/u.test(label);
}

/** A PDF line or prose total cannot establish delivered line values. Give the
 * reader a reproducible candidate only when exactly one complete column agrees. */
function possibleTotal(table: Table, value: bigint, currency: boolean): SourceCheck | undefined {
  const key = commonKey(table, table);
  if (!key || table.rows.length > limits.comparisons || !indexRows(table, key)) return;
  const columns = columnsFor(table, table, key);
  const quantity = table.names.indexOf('quantity'),
    price = table.names.indexOf('price');
  if (!table.names.includes('amount') && quantity >= 0 && price >= 0)
    columns.push({ source: quantity, result: -1, product: [quantity, price] });
  if (columns.length * table.rows.length > limits.comparisons) return;
  let candidate: SourceCheck | undefined;
  for (const column of columns) {
    const name = table.names[column.result] ?? 'amount';
    const label = table.headers[column.result] ?? '数量 × 单价';
    if (name === 'price' || (currency && !moneyColumn(name, label))) continue;
    const bases = table.rows.map((row) => expectedValue(row, column));
    if (
      !bases.every((base) => base !== undefined) ||
      bases.reduce((sum, base) => sum + base.value, 0n) !== value
    )
      continue;
    if (
      !column.product &&
      table.total?.cells[column.source].trim() &&
      decimal(table.total.cells[column.source]) !== value
    )
      continue;
    if (candidate) return;
    const terms = bases.map((base) => base.expression.split(' = ')[0]);
    const sources = table.rows.flatMap((row) =>
      (column.product ?? [column.source]).map((i) => hit(table.doc, row, i)),
    );
    candidate = {
      kind: 'possible-total',
      label: '原表 · ' + label + '合计',
      expected: display(value),
      actual: '未逐行核对',
      status: 'unknown',
      expression: terms.join(' + ') + ' = ' + display(value),
      sources,
      results: [],
    };
  }
  return candidate;
}

function compare(
  source: Table,
  result: Table,
  value: bigint,
  currency: boolean,
  anchors: number,
  focus?: SourceFocus,
): SourceCheck[] | undefined {
  const key = commonKey(source, result);
  if (!key || source.rows.length !== result.rows.length || source.rows.length > limits.comparisons) return;
  const original = indexRows(source, key),
    delivered = indexRows(result, key);
  if (!original || !delivered || [...original.keys()].some((id) => !delivered.has(id))) return;
  const columns = columnsFor(source, result, key);
  if (!columns.length || (original.size + 3) * columns.length > limits.comparisons) return;
  const checks: SourceCheck[] = [];
  let bound = 0;
  for (const column of columns) {
    const expected: bigint[] = [],
      actual: bigint[] = [];
    const label = result.headers[column.result];
    const monetary = moneyColumn(result.names[column.result], label);
    const originals: SourceHit[] = [],
      outputs: SourceHit[] = [];
    for (const [id, row] of original) {
      const output = delivered.get(id)!;
      const base = expectedValue(row, column),
        number = decimal(output.cells[column.result]);
      if (!base || number === undefined) return;
      expected.push(base.value);
      actual.push(number);
      if (
        number === value &&
        selected(output, column.result, focus) &&
        (!currency || monetary || /[¥￥元]/u.test(output.cells[column.result]))
      )
        bound++;
      const from = (column.product ?? [column.source]).map((index) => hit(source.doc, row, index));
      const to = hit(result.doc, output, column.result);
      originals.push(...from);
      outputs.push(to);
      checks.push(check('detail', id + ' · ' + label, base.value, number, base.expression, from, [to]));
    }
    const sum = expected.reduce((total, n) => total + n, 0n);
    const reported = actual.reduce((total, n) => total + n, 0n);
    const sourceFormula = sumExpression(expected, sum);
    const resultFormula = sumExpression(actual, reported);
    // Only totals from complete columns. An explicit total is checked separately
    // so two compensating edits cannot mask a wrong detail or stale footer.
    if (source.total && !column.product && source.total.cells[column.source].trim()) {
      const stated = decimal(source.total.cells[column.source]);
      if (stated === undefined) return;
      checks.push(
        check(
          'source-total',
          '原表 · ' + label + '合计',
          sum,
          stated,
          sourceFormula,
          [...originals, hit(source.doc, source.total, column.source)],
          [],
        ),
      );
    }
    const total = result.total;
    const hasTotal = total && total.cells[column.result].trim();
    if (hasTotal) {
      const stated = decimal(total.cells[column.result]);
      if (stated === undefined) return;
      if (
        stated === value &&
        selected(total, column.result, focus) &&
        (!currency || monetary || /[¥￥元]/u.test(total.cells[column.result]))
      )
        bound++;
      checks.push(
        check('result-total', '交付表 · ' + label + '合计', reported, stated, resultFormula, originals, [
          ...outputs,
          hit(result.doc, total, column.result),
        ]),
      );
    }
    if (hasTotal || result.names[column.result] !== 'price') {
      const implicit = !anchors && !hasTotal && reported === value && (!currency || monetary);
      checks.push(
        check(
          implicit ? 'implicit-total' : 'column-total',
          label + '列合计',
          sum,
          reported,
          '原表 ' + sourceFormula + '，交付表 ' + resultFormula,
          originals,
          outputs,
        ),
      );
    }
  }
  // A literal in the report (including prose and IDs) must itself be a checked
  // value. An unrelated column that happens to sum to it is not evidence.
  if (anchors && bound !== anchors) return;
  return checks;
}

function hitSize(item: SourceHit) {
  return (
    item.path.length +
    item.version.length +
    (item.sheet?.length ?? 0) +
    item.cells.reduce((length, cell) => length + cell.length + 4, 100)
  );
}

/** Locate identical numeric tokens independently of the stricter table checks.
 * An optional focus binds a click to a particular archived result and cell.
 * With no focus, ambiguous files and free text can only supply locations. */
export function traceDeliveryNumber(
  input: string,
  documents: readonly SourceDocument[],
  focus?: SourceFocus,
): DeliveryTrace {
  const hits: SourceHit[] = [];
  const located = (reason: string): DeliveryTrace => ({
    status: hits.length ? 'located' : 'unknown',
    reason,
    hits,
    checks: [],
  });
  const value = typeof input === 'string' ? decimal(input) : undefined;
  if (value === undefined) return located('请选择一个完整数字。');
  if (!withinLimits(documents)) return located('快照版本或数据范围无效，无法逐行核对。');
  const results = documents.filter((doc) => doc.role === 'result' && (!focus || sameFile(doc, focus)));
  if (focus && results.length !== 1) return located('找不到所选交付版本。');
  let budget = limits.evidenceChars;
  let anchors = 0;
  const referenced = new Set<SourceDocument>();
  for (const doc of documents) {
    if (focus && doc.role === 'result' && !sameFile(doc, focus)) continue;
    for (const line of doc.rows)
      for (let i = 0; i < line.cells.length; i++) {
        if (!contains(line.cells[i], value)) continue;
        const point = hit(doc, line, i);
        if (hits.length >= limits.hits || (budget -= hitSize(point)) < 0)
          return located('相同数字过多，仅列出部分位置，未完成核对。');
        hits.push(point);
        if (doc.role === 'result' && selected(line, i, focus)) {
          anchors++;
          referenced.add(doc);
        }
      }
  }
  if (
    focus &&
    [focus.row, focus.column, focus.sheet, focus.page, focus.record].some((item) => item !== undefined) &&
    !anchors
  )
    return located('所选位置没有这个数字，不能用其他位置替代。');
  if (documents.some((doc) => doc.complete !== true && (doc.role === 'source' || results.includes(doc))))
    return located('缺少完整快照，只能定位现有文字，未逐行核对。');
  const sources = documents
    .filter((doc) => doc.role === 'source')
    .map(tableOf)
    .filter((table) => !!table);
  const currency = /[¥￥元]/u.test(input);
  if (
    sources.length === 1 &&
    (!results.length ||
      (referenced.size === 1 && [...referenced][0].rows.every((row) => row.cells.length === 1)))
  ) {
    const candidate = possibleTotal(sources[0], value, currency);
    if (
      candidate &&
      candidate.sources.reduce((size, item) => size + hitSize(item), candidate.expression.length) <= budget
    )
      return {
        status: 'located',
        reason: '原表有一列可算出同值，缺少交付明细，无法逐行核对。',
        hits,
        checks: [candidate],
      };
  }
  if (!sources.length || !results.length)
    return located(
      hits.length ? '找到相同数字，缺少可逐行对照的原表或交付表。' : '没有找到相同数字或可复算的表格。',
    );
  if (sources.length !== 1 || referenced.size > 1) return located('有多个候选版本，请选定要核对的表格。');
  const candidates = referenced.size ? [...referenced] : results;
  let checks: SourceCheck[] | undefined;
  for (const doc of candidates) {
    const table = tableOf(doc);
    if (!table) continue;
    const pair = compare(sources[0], table, value, currency, anchors, focus);
    if (!pair) continue;
    if (!anchors) {
      const totals = pair.filter(check => check.kind === 'implicit-total');
      if (totals.length > 1) return located('多列的合计相同，无法确定要核对哪一列。');
      if (!totals.length) continue;
    }
    if (checks) return located('多个表格有相同合计，无法判断数字来自哪一份。');
    checks = pair;
  }
  if (!checks)
    return located(
      hits.length
        ? '仅找到相同数字。需要唯一行标识和完整、可比较的数值列才能复算。'
        : '没有找到对应的数字或可复算的列合计。',
    );
  for (const entry of checks) {
    budget -= entry.expression.length + entry.label.length;
    for (const point of [...entry.sources, ...entry.results]) budget -= hitSize(point);
    if (budget < 0) return located('逐行依据超出展示范围，未返回部分核对结论。');
  }
  const mismatch = checks.some((entry) => entry.status === 'mismatch');
  return {
    status: mismatch ? 'mismatch' : 'matched',
    hits,
    checks,
    reason: mismatch
      ? '原表与交付表的明细或合计不一致，请查看差异行。'
      : '按行标识核对了下列数值和计算，仅适用于所列版本和字段。',
  };
}
