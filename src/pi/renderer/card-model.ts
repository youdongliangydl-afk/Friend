import {
  evaluateGeneratedCalculator, formatGeneratedNumber, generatedCellText, generatedTotals,
  generatedCalculatorDraft, generatedTableDraft, parseGeneratedNumber, readGeneratedUI, visibleGeneratedRows,
  type GeneratedCalculator, type GeneratedCell, type GeneratedSlider, type GeneratedTable,
} from '../generated-ui';
import type { Message } from '../shared';

const measured = (value: string, unit?: string) => unit ? value + ' ' + unit : value;
export function rowLabel(card: GeneratedTable, row: GeneratedCell[], index: number) {
  const label = row.find((value, column) => card.columns[column].type === 'text' &&
    typeof value === 'string' && value.trim());
  return typeof label === 'string' ? label : `第 ${index + 1} 行`;
}

// Bind only a direct reply to the preceding successful tool, never across turns.
export function cardReplies(messages: readonly Message[]) {
  const byTool = new Map<string, Message>();
  const estimates = new Set<string>();
  const tables = new Set<string>();
  let tool: Message | undefined;
  for (const message of messages) {
    if (message.backgroundStart !== undefined) tool = undefined;
    if (tool && message.role === 'assistant' && !message.error && message.text.trim()) {
      byTool.set(tool.id, message);
      const spec = readGeneratedUI(tool.text);
      if (spec?.kind === 'calculator') estimates.add(message.id);
      if (spec?.kind === 'table') tables.add(message.id);
    }
    tool = message.role === 'tool' && message.tool === 'show_ui' && !message.error && !message.running
      ? message : undefined;
  }
  return { byTool, estimates, tables };
}

export function tableHint(card: GeneratedTable, reply = '') {
  const conclusion = reply.trim().match(/^([^。！？\n]{1,70}[。！？])/u)?.[1];
  const filters = reply.matchAll(/(?:筛选|只看|过滤|搜索)\s*[「“"‘']([^」”"’'\n]{1,24})[」”"’']/gu);
  for (const [, match] of filters) {
    const query = match.trim();
    const count = visibleGeneratedRows(card.rows, query).length;
    if (count > 0 && count < card.rows.length) return { conclusion, query };
  }
  const mentioned = !!conclusion && card.rows.some((row, i) => conclusion.includes(rowLabel(card, row, i)));
  return { conclusion: mentioned ? conclusion : undefined };
}

const dayNames = '一二三四五六日';
const hours: Record<string, number> = {
  凌晨: 2, 清晨: 5, 早晨: 6, 早上: 7, 早场: 8, 上午: 9, 中午: 12, 午间: 13,
  下午: 15, 傍晚: 18, 晚上: 19, 晚场: 20, 夜间: 21, 深夜: 23,
};
const periodToken = new RegExp('^(' + Object.keys(hours).join('|') + ')');
function moment(text: string) {
  let rest = text.normalize('NFKC').trim().replace(/\s+/gu, '');
  let day = 0;
  let family = 'clock';
  const iso = /^(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?:日|号)?/u.exec(rest);
  const week = /^(?:星期|周|礼拜)([一二三四五六日天])/u.exec(rest);
  if (iso) {
    const date = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
    if (date.getUTCFullYear() !== +iso[1] || date.getUTCMonth() + 1 !== +iso[2] || date.getUTCDate() !== +iso[3]) return;
    day = date.getTime() / 86400000;
    rest = rest.slice(iso[0].length);
    family = 'date';
  } else if (week) {
    day = dayNames.indexOf(week[1] === '天' ? '日' : week[1]);
    rest = rest.slice(week[0].length);
    family = 'week';
  }
  if (!rest) return family === 'clock' ? undefined : { family: family + '-day', stamp: day * 1440 };
  const period = periodToken.exec(rest)?.[0];
  if (period) rest = rest.slice(period.length);
  if (!rest && period) return { family: family + '-period', stamp: day * 1440 + hours[period] * 60 };
  const exact = /^(\d{1,2}):(\d{2})(?:[-–—~至](\d{1,2}):(\d{2}))?$/u.exec(rest);
  if (!exact || +exact[1] > 23 || +exact[2] > 59 || +exact[3] > 23 || +exact[4] > 59) return;
  let hour = +exact[1];
  if (period && hours[period] >= 12 && hour < 12) hour += 12;
  if (period && hours[period] < 12 && hour >= 12) return;
  return { family: family + '-exact', stamp: day * 1440 + hour * 60 + +exact[2] };
}

export function chronologicalRows<T extends { label: string }>(items: readonly T[]): T[] | undefined {
  if (items.length < 2) return;
  const times = items.map(item => moment(item.label));
  if (!times[0] || times.some(t => t?.family !== times[0]?.family) ||
      new Set(times.map(t => t?.stamp)).size !== items.length) return;
  return items.map((item, i) => ({ item, time: times[i]!.stamp }))
    .sort((a, b) => a.time - b.time).map(entry => entry.item);
}

/** Use the same token grammar as compiled arithmetic. Scientific notation is one literal. */
export function numericFormula(card: GeneratedCalculator, metric: number, values: readonly number[]) {
  const { formula, unit } = card.metrics[metric];
  const terms = formula.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z][A-Za-z0-9_]*|[()+*/-]/g) ?? [];
  return terms.map((term, offset) => {
    const index = card.sliders.findIndex(slider => slider.id === term);
    if (index >= 0) {
      const n = values[index];
      const label = measured(formatGeneratedNumber(n), card.sliders[index].unit);
      return n < 0 ? '(' + label + ')' : label;
    }
    if (term === '*') return '×';
    if (term === '/') return '÷';
    if (term === '-') return '−';
    if (/^[.\d]/.test(term) && ['+', '-'].includes(terms[offset - 1]) && offset === terms.length - 1)
      return measured(term, unit);
    return term;
  }).join(' ').replaceAll('( ', '(').replaceAll(' )', ')');
}

export function rangeIssue(slider: GeneratedSlider, raw: string) {
  const value = parseGeneratedNumber(raw);
  const unit = slider.unit;
  const min = measured(formatGeneratedNumber(slider.min), unit);
  const max = measured(formatGeneratedNumber(slider.max), unit);
  const limits = formatGeneratedNumber(slider.min) + ' 到 ' + formatGeneratedNumber(slider.max);
  const guide = Number.isInteger(slider.min) && slider.step === 1
    ? `请输入 ${limits} 之间的整数。`
    : `请输入 ${limits} 之间的数值，步长 ${formatGeneratedNumber(slider.step)}。`;
  if (value === undefined || (value >= slider.min && value <= slider.max)) return { guide };
  const high = value > slider.max;
  const bound = high ? slider.max : slider.min;
  const difference = measured(formatGeneratedNumber(Math.abs(value - bound)), unit);
  const reason = high ? `最多 ${max}，超出 ${difference}。` : `最少 ${min}，还差 ${difference}。`;
  return { guide, reason, bound, label: high ? max : min };
}

export type CellEdits = Record<string, string>;
export function applyEdits(card: GeneratedTable, edits: CellEdits) {
  const invalid = new Set<string>();
  const rows = card.rows.map((row, ri) =>
    row.map((original, ci) => {
      const address = `${ri}:${ci}`;
      const entry = edits[address];
      if (entry === undefined) return original;
      if (entry === '') return null;
      if (card.columns[ci].type === 'text') return entry;
      if (!entry.trim()) return null;
      const number = parseGeneratedNumber(entry);
      if (number !== undefined) return number;
      invalid.add(address);
      return null;
    }),
  );
  return { rows, invalid };
}

export function undoSelected(edits: CellEdits, selected: ReadonlySet<number>) {
  return Object.fromEntries(Object.entries(edits).filter(([address]) => !selected.has(Number(address.split(':')[0]))));
}

export type CardSnapshot = {
  source: string;
  title: string;
  detail: string;
  request: string;
  summary: string;
  changes: string[];
  amount?: string;
};
export function tableSnapshot(source: string, card: GeneratedTable, rows: GeneratedCell[][], order: number[], query: string): CardSnapshot {
  const selected = new Set(order);
  const changes = order.flatMap(index => card.rows[index].flatMap((original, ci) => {
    const value = rows[index][ci];
    if (value === original) return [];
    return [`${rowLabel(card, card.rows[index], index)} · ${card.columns[ci].label} ${generatedCellText(original)} → ${generatedCellText(value)}`];
  }));
  const totals = generatedTotals(card.columns, rows, selected);
  const summary = totals.map(({ column, total, count }) =>
      column.label + ' ' + measured(generatedCellText(total), column.unit) +
      (count < order.length ? `（已知 ${count}/${order.length} 行）` : '')).join(' · ');
  const scope = (query.trim() ? '筛选「' + query.trim() + '」 · ' : '') + '已选 ' + order.length + ' 行';
  return {
    source, title: card.title + ' · ' + scope, summary, changes,
    request: changes.length ? '请按我调整后的数据继续分析。' : '请按所选数据继续分析。',
    detail: [generatedTableDraft(card, rows, selected, `来源「${card.title}」 · ${scope}`), ...(changes.length ? ['试改（原值 → 试改值，原数据未改）', ...changes] : [])].join('\n'),
  };
}

export function calculatorSnapshot(source: string, card: GeneratedCalculator, values: number[]): CardSnapshot {
  const results = evaluateGeneratedCalculator(card, values);
  const last = card.metrics.at(-1)!;
  const result = results.at(-1);
  const amount = result == null ? '不可计算' : measured(formatGeneratedNumber(result, last.decimals), last.unit);
  const parameters = card.sliders.map((slider, i) => slider.label + ' ' + measured(formatGeneratedNumber(values[i]), slider.unit));
  const summary = [...parameters, last.label + ' ' + amount].join(' · ');
  return {
    source, title: card.title, changes: [], summary, amount,
    request: '请按所选参数和结果继续分析。',
    detail: generatedCalculatorDraft(card, values, `来源「${card.title}」 · 所选试算`),
  };
}
