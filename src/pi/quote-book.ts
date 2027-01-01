import { sourceRows } from './delivery-source-rows';

export type QuoteCurrency = 'CNY' | 'USD' | 'HKD' | 'EUR' | 'GBP' | 'AUD' | 'CAD';
export type QuoteItem = { name: string; amountCents: number };

export type QuoteCalculation = {
  items: QuoteItem[];
  currency: QuoteCurrency;
  budgetCents: number;
  totalCents: number;
  remainingCents: number;
};

export type QuoteBookIssue = {
  kind: 'budget' | 'missing' | 'duplicate' | 'currency' | 'total';
  message: string;
  items: string[];
  verifiedItems: QuoteItem[];
  currency?: QuoteCurrency;
};

type Money = { cents: number; currency?: QuoteCurrency };
type QuoteRow = { name: string; amount: string; currency?: string };
type TableKind = 'tsv' | 'csv' | 'pipe';
type Columns = { name: number; amount: number; currency: number; width: number; unit?: string };
type QuoteAnalysis = { ok: true; calculation: QuoteCalculation } | { ok: false; issue: QuoteBookIssue };

const MAX_TEXT = 64_000;
const MAX_ITEMS = 200;
const MAX_NAME = 100;
// Excel retains at most 15 significant digits.
const MAX_CENTS = 999_999_999_999_999;
const CURRENCIES = {
  CNY: ['CNY', 'RMB', '人民币', '元'],
  USD: ['USD', '美元', 'US$'],
  HKD: ['HKD', '港币', '港元', 'HK$'],
  EUR: ['EUR', '欧元', '€'],
  GBP: ['GBP', '英镑', '£'],
  AUD: ['AUD', '澳元', 'A$'],
  CAD: ['CAD', '加元', 'C$'],
} as const;
const unitPattern = Object.values(CURRENCIES).flat()
  .map(unit => unit.replace(/[$]/gu, '\\$')).sort((a, b) => b.length - a.length).join('|');
const moneyPattern = new RegExp(
  `^(?:(${unitPattern})\\s*)?([0-9][0-9,.]*|[零〇一二两三四五六七八九十百千万亿点]+)(?:\\s*(${unitPattern}))?$`,
  'iu',
);
const itemHeadings = /^(?:项目|报价项目|报价条目|条目|明细|项目名称|品名|商品|名称|item|description)$/iu;
const totalHeadings = /^(?:合计|总计|总金额|总价|总报价|报价合计|应付金额|total|grand total)$/iu;
const amountHeadings = /^(?:金额|报价金额|报价|报价\s*金额|小计|行金额|总价|amount|line total)(?:\s*\(([^()]+)\))?$/iu;
const currencyHeadings = /^(?:币种|货币|currency)$/iu;
const zhDigits = '零一二三四五六七八九';
const zhUnits = new Map([['十', 10], ['百', 100], ['千', 1000]]);
const zhDigitsOnly = /^[零一二三四五六七八九]+$/u;

function asCurrency(text: string): QuoteCurrency | undefined {
  const normalized = text.normalize('NFKC').trim().toUpperCase();
  return (Object.keys(CURRENCIES) as QuoteCurrency[]).find(code =>
    CURRENCIES[code].some(unit => unit.normalize('NFKC') === normalized));
}

function chineseSection(input: string): number | undefined {
  if (input === '') return 0;
  const section = input.replace(/^零(?=[一二三四五六七八九])/u, '');
  if (zhDigitsOnly.test(section)) return section.length === 1 ? zhDigits.indexOf(section) : undefined;
  const pattern = /(零)?([一二三四五六七八九])?([十百千])|(零)?([一二三四五六七八九])$/gu;
  let consumed = 0;
  let previousUnit = 10_000;
  let value = 0;
  for (const match of section.matchAll(pattern)) {
    const [, zero, digit, unit, lastZero, lastDigit] = match;
    const magnitude = unit ? zhUnits.get(unit)! : 1;
    const skipped = !!(zero || lastZero);
    if (match.index !== consumed || magnitude >= previousUnit ||
        (!digit && unit && (unit !== '十' || consumed > 0 || skipped)) ||
        (consumed > 0 && skipped !== (previousUnit / magnitude > 10))) return undefined;
    value += (lastDigit ? zhDigits.indexOf(lastDigit) : digit ? zhDigits.indexOf(digit) : 1) * magnitude;
    consumed += match[0].length;
    previousUnit = magnitude;
  }
  return consumed === section.length ? value : undefined;
}

function chineseAmount(value: string): string | undefined {
  const normalized = value.replace(/〇/gu, '零').replace(/两/gu, '二');
  const [whole, fraction, extra] = normalized.split('点');
  if (!whole || extra !== undefined || fraction !== undefined && !/^[零一二三四五六七八九]{1,2}$/u.test(fraction)) return;
  const decimal = fraction === undefined ? '' : '.' + [...fraction].map(char => zhDigits.indexOf(char)).join('');
  if (zhDigitsOnly.test(whole)) return [...whole].map(char => zhDigits.indexOf(char)).join('') + decimal;
  const groups = /^(?:(.+)亿)?(?:(.+)万)?([^亿万]*)$/u.exec(whole);
  if (!groups) return;
  const [, billion, tenThousand, bottom] = groups;
  const high = chineseSection(billion ?? '');
  const middle = chineseSection(tenThousand ?? '');
  const low = chineseSection(bottom);
  if (high === undefined || middle === undefined || low === undefined ||
      billion && high === 0 || tenThousand && middle === 0 ||
      (billion || tenThousand) && bottom && low < 1000 && !bottom.startsWith('零') ||
      billion && tenThousand && middle < 1000 && !tenThousand.startsWith('零')) return;
  return String(high * 100_000_000 + middle * 10_000 + low) + decimal;
}

function centsFromDecimal(value: string): number | undefined {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(value)) return;
  const [whole, fraction = ''] = value.replace(/,/gu, '').split('.');
  const cents = Number(whole + fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents <= MAX_CENTS ? cents : undefined;
}

function parseMoney(value: string): Money | undefined {
  if (value.length > 64) return;
  const match = moneyPattern.exec(value.normalize('NFKC').trim());
  if (!match) return;
  const [, before, amount, after] = match;
  const prefix = before && asCurrency(before);
  const suffix = after && asCurrency(after);
  if (prefix && suffix && prefix !== suffix) return;
  const decimal = /^\d/u.test(amount) ? amount : chineseAmount(amount);
  const cents = decimal === undefined ? undefined : centsFromDecimal(decimal);
  if (cents !== undefined) return { cents, currency: prefix || suffix || undefined };
}

function csvCells(line: string): string[] | undefined {
  const parsed = sourceRows('quote.csv', line);
  if (parsed.complete && parsed.rows.length === 1) return parsed.rows[0].cells.map(value => value.trim());
}

function rowCells(line: string, kind: TableKind | undefined): string[] | undefined {
  if (kind === 'tsv') return line.split('\t').map(value => value.trim());
  if (kind === 'pipe') return line.trim().replace(/^\||\|$/gu, '').split('|').map(value => value.trim());
  if (kind === 'csv') return csvCells(line);
}

function findColumns(cells: string[] | undefined): Columns | undefined {
  if (!cells) return;
  const names = cells.flatMap((cell, index) => itemHeadings.test(cell) ? [index] : []);
  const amounts = cells.flatMap((cell, index) => amountHeadings.test(cell) ? [index] : []);
  const currencies = cells.flatMap((cell, index) => currencyHeadings.test(cell) ? [index] : []);
  if (names.length !== 1 || amounts.length !== 1 || currencies.length > 1) return;
  return {
    name: names[0], amount: amounts[0], currency: currencies[0] ?? -1, width: cells.length,
    unit: amountHeadings.exec(cells[amounts[0]])?.[1],
  };
}

function splitRows(input: string): { rows: QuoteRow[]; units: string[]; ambiguous: string[] } {
  const rows: QuoteRow[] = [];
  const units: string[] = [];
  const ambiguous: string[] = [];
  let columns: Columns | undefined;
  let tableKind: TableKind | undefined;
  for (const raw of input.normalize('NFKC').split(/\r\n?|\n/u)) {
    const line = raw.trim();
    if (!line || /^[-=_\s|]+$/u.test(line)) continue;
    if (/^--- 工作表\s*:/u.test(line)) {
      if (/\(隐藏\)/u.test(line)) ambiguous.push(line);
      columns = undefined;
      tableKind = undefined;
      continue;
    }
    if (/(?:已截断|无缓存结果|公式无缓存)/u.test(line)) {
      ambiguous.push(line.slice(0, MAX_NAME));
      continue;
    }
    const currencyLine = /^(?:结算币种|币种|货币|currency)\s*[:=]\s*(.+)$/iu.exec(line);
    if (currencyLine) {
      units.push(currencyLine[1]);
      continue;
    }
    const delimiter = tableKind ?? (raw.includes('\t') ? 'tsv' : raw.includes('|') ? 'pipe' : raw.includes(',') ? 'csv' : undefined);
    const cells = rowCells(raw, delimiter);
    const nextColumns = findColumns(cells);
    if (nextColumns) {
      columns = nextColumns;
      tableKind = delimiter;
      if (columns.unit) units.push(columns.unit);
      continue;
    }
    if (/^(?:报价单|报价明细|报价清单|活动报价|quote|quotation)(?:\s*[:：])?$/iu.test(line)) continue;
    if (/^(?:日期|报价日期|报价编号|报价有效期|供应商|客户)\s*[:=]\s*.+$/u.test(line)) continue;
    if (columns) {
      const name = cells?.[columns.name] ?? '';
      if (cells?.length === columns.width && name) rows.push({
        name, amount: cells[columns.amount] ?? '', currency: columns.currency >= 0 ? cells[columns.currency] ?? '' : undefined,
      });
      else if (name) rows.push({ name, amount: '' });
      else if (raw.includes('\t') || raw.includes('|') || line.includes(',')) ambiguous.push(line.slice(0, MAX_NAME));
      else rows.push({ name: line, amount: '' });
      continue;
    }
    if ((raw.includes('\t') || raw.includes('|')) && cells?.length === 2) {
      rows.push({ name: cells[0], amount: cells[1] });
      continue;
    }
    for (const part of line.split(/;|,(?!\d)/u)) {
      const segment = part.trim().replace(/^(?:[-•*]\s+|\d+[.)、]\s*)/u, '');
      if (!segment) continue;
      const labeled = /^(.+?)\s*(?:[:=]|\s+[—–]\s+)\s*(.*)$/u.exec(segment);
      const spaced = /^(.+?)\s+(.+)$/u.exec(segment);
      const attached = /^(.+?[^\d.,\s])\s*(\d[\d.,]*\s*[^\d\s.,].*)$/u.exec(segment);
      if (labeled) rows.push({ name: labeled[1], amount: labeled[2] });
      else if (spaced && parseMoney(spaced[2])) rows.push({ name: spaced[1], amount: spaced[2] });
      else if (attached && parseMoney(attached[2])?.currency) rows.push({ name: attached[1], amount: attached[2] });
      else {
        const omitted = /^(.+?)\s*(?:另计|另算|待定|未报价|待报价)$/u.exec(segment);
        rows.push({ name: omitted?.[1] ?? segment, amount: '' });
      }
    }
  }
  return { rows, units, ambiguous };
}

function itemKey(name: string): string {
  return name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

function validItemName(name: string): boolean {
  return !!name && name.length <= MAX_NAME &&
    name !== '预算' && name !== '预算余额' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]/u.test(name);
}

function issue(kind: QuoteBookIssue['kind'], message: string, items: string[] = [], verifiedItems: QuoteItem[] = [],
    currency?: QuoteCurrency): QuoteAnalysis {
  return { ok: false, issue: { kind, message, items, verifiedItems, ...(currency && { currency }) } };
}

function parseBudget(value: string | number): Money | undefined {
  const budget = typeof value === 'string' ? parseMoney(value) : { cents: value };
  if (budget && Number.isSafeInteger(budget.cents) && budget.cents >= 0 && budget.cents <= MAX_CENTS) return budget;
}

/** Only explicit line amounts count. Missing, ambiguous or conflicting rows block the entire calculation. */
export function analyzeQuote(input: { text: string; budget: string | number; currency?: string }): QuoteAnalysis {
  const budget = parseBudget(input.budget);
  if (!budget) return issue('budget', '请确认预算金额');
  if (input.text.length > MAX_TEXT) return issue('missing', '报价太长，请提供明细条目');
  const { rows, units, ambiguous } = splitRows(input.text);
  if (rows.length > MAX_ITEMS + 1) return issue('missing', '报价条目过多，请分开核算');
  const sourceUnits = units.map(asCurrency);
  const preferred = input.currency === undefined ? undefined : asCurrency(input.currency);
  if (input.currency !== undefined && !preferred || sourceUnits.some(unit => !unit))
    return issue('currency', '请确认币种', units);
  if (new Set(sourceUnits).size > 1) return issue('currency', '报价含不同币种', units);
  const sourceCurrency = sourceUnits[0];
  const explicit = rows.flatMap(row => [parseMoney(row.amount)?.currency, row.currency && asCurrency(row.currency)])
    .filter((value): value is QuoteCurrency => Boolean(value));
  const expectedCurrency = budget.currency ?? preferred ?? sourceCurrency ?? explicit[0];
  if (!expectedCurrency) return issue('currency', '请确认币种');
  if (preferred && preferred !== expectedCurrency || sourceCurrency && sourceCurrency !== expectedCurrency)
    return issue('currency', '报价与预算币种不同', units);
  const distinctCurrencies = new Set(explicit);
  const inferredCurrency = sourceCurrency ?? preferred ?? (distinctCurrencies.size === 1 ? explicit[0] : undefined);
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  const different: string[] = [];
  const missing = [...ambiguous];
  const matched: QuoteItem[] = [];
  const totals: number[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    const key = itemKey(name);
    if (!validItemName(name)) {
      missing.push(name.slice(0, MAX_NAME) || '项目名称');
      continue;
    }
    const total = totalHeadings.test(name);
    if (!total && seen.has(key)) duplicate.add(key);
    if (!total) seen.add(key);
    const amount = parseMoney(row.amount);
    if (!amount) {
      if (/^(?:[¥$]\s*\d|[A-Z]{3}\s*\d|\d[\d,.]*\s*[A-Z]{3}$)/u.test(row.amount.trim())) different.push(name);
      else missing.push(name);
      continue;
    }
    const rowCurrency = row.currency === undefined ? undefined : asCurrency(row.currency);
    const currency = amount.currency ?? rowCurrency ?? inferredCurrency;
    if (row.currency !== undefined && !rowCurrency || !currency || currency !== expectedCurrency ||
        rowCurrency && rowCurrency !== currency) {
      different.push(name);
      continue;
    }
    if (total) totals.push(amount.cents);
    else matched.push({ name, amountCents: amount.cents });
  }
  const items = matched.filter(item => !duplicate.has(itemKey(item.name)));
  const repeats = [...new Map(rows.filter(row => duplicate.has(itemKey(row.name))).map(row => [itemKey(row.name), row.name])).values()];
  const blocked = [...new Set([...repeats, ...different, ...missing])];
  if (different.length && repeats.length) return issue('duplicate', '有重复条目，币种也需核对', blocked, items, expectedCurrency);
  if (repeats.length) return issue('duplicate', '请确认重复条目', blocked, items, expectedCurrency);
  if (different.length) return issue('currency', '部分金额币种不同或未注明', blocked, items, expectedCurrency);
  if (missing.length || !items.length) return issue('missing', '请补充报价金额', blocked, items, expectedCurrency);
  if (items.length > MAX_ITEMS) return issue('missing', '报价条目过多，请分开核算');
  const totalCents = items.reduce((sum, item) => sum + item.amountCents, 0);
  if (totalCents > MAX_CENTS || totals.length > 1 || totals.length === 1 && totals[0] !== totalCents)
    return issue('total', '报价合计与明细不一致', ['合计'], items, expectedCurrency);
  return { ok: true, calculation: {
    items, currency: expectedCurrency, budgetCents: budget.cents, totalCents, remainingCents: budget.cents - totalCents,
  } };
}

/** A budget revision retains the exact verified items, order and currency. */
export function reviseQuoteBudget(calculation: QuoteCalculation, value: string | number): QuoteAnalysis {
  if (!quoteCalculationIsValid(calculation)) return issue('missing', '请先核对报价明细');
  const budget = parseBudget(value);
  if (!budget) return issue('budget', '请确认预算金额');
  if (budget.currency && budget.currency !== calculation.currency)
    return issue('currency', '报价与预算币种不同');
  return { ok: true, calculation: {
    ...calculation, budgetCents: budget.cents, remainingCents: budget.cents - calculation.totalCents,
  } };
}

export function quoteCalculationIsValid(value: QuoteCalculation): boolean {
  if (!value || !Array.isArray(value.items) || !value.items.length || value.items.length > MAX_ITEMS ||
      !Object.hasOwn(CURRENCIES, value.currency) || !Number.isSafeInteger(value.budgetCents) ||
      value.budgetCents < 0 || value.budgetCents > MAX_CENTS) return false;
  if (value.items.some(item => !item || typeof item.name !== 'string' || item.name !== item.name.trim() ||
      !validItemName(item.name) || totalHeadings.test(item.name) ||
      !Number.isSafeInteger(item.amountCents) || item.amountCents < 0 || item.amountCents > MAX_CENTS)) return false;
  const total = value.items.reduce((sum, item) => sum + item.amountCents, 0);
  return new Set(value.items.map(item => itemKey(item.name))).size === value.items.length &&
    total <= MAX_CENTS && value.totalCents === total && value.remainingCents === value.budgetCents - total;
}
