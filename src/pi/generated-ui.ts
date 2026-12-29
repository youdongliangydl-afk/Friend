import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

export const MAX_GENERATED_UI_CHARS = 24_000;
export const MAX_GENERATED_CELL_CHARS = 200;
const MAX_NUMBER = 1e12;
const strict = { additionalProperties: false };
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const number = Type.Number({ minimum: -MAX_NUMBER, maximum: MAX_NUMBER });
const unit = Type.Optional(text(32));
const columnSchema = Type.Object(
  { label: text(64), type: Type.Union([Type.Literal('text'), Type.Literal('number')]), unit },
  strict,
);
const cellSchema = Type.Union([Type.String({ maxLength: MAX_GENERATED_CELL_CHARS }), number, Type.Null()]);
const tableFields = {
  columns: Type.Array(columnSchema, { minItems: 1, maxItems: 8 }),
  rows: Type.Array(Type.Array(cellSchema, { minItems: 1, maxItems: 8 }), { minItems: 1, maxItems: 50 }),
  view: Type.Optional(Type.Union([Type.Literal('table'), Type.Literal('bar'), Type.Literal('line')])),
};
const sliderId = Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]{0,31}$' });
const sliderSchema = Type.Object(
  {
    id: sliderId,
    label: text(64),
    min: number,
    max: number,
    step: Type.Number({ exclusiveMinimum: 0, maximum: MAX_NUMBER }),
    value: number,
    trial: Type.Optional(number),
    unit,
  },
  strict,
);
const metricSchema = Type.Object(
  {
    label: text(64),
    formula: text(160),
    unit,
    decimals: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
  },
  strict,
);
const calculatorFields = {
  sliders: Type.Array(sliderSchema, { minItems: 1, maxItems: 6 }),
  metrics: Type.Array(metricSchema, { minItems: 1, maxItems: 8 }),
  // A point can reference a slider, carry a known constant, or leave a gap.
  trend: Type.Optional(Type.Array(
    Type.Object({ label: text(64), value: Type.Union([number, sliderId, Type.Null()]) }, strict),
    { minItems: 2, maxItems: 50 },
  )),
};
const headings = { title: text(120), description: Type.Optional(text(600)) };

// Function calling uses a single object schema, including on providers without a root union.
// The two strict variants below also enforce which nested fields belong to each kind.
export const generatedUISchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('table'), Type.Literal('calculator')]),
    ...headings,
    columns: Type.Optional(tableFields.columns),
    rows: Type.Optional(tableFields.rows),
    view: tableFields.view,
    sliders: Type.Optional(calculatorFields.sliders),
    metrics: Type.Optional(calculatorFields.metrics),
    trend: calculatorFields.trend,
  },
  strict,
);
const tableSchema = Type.Object({ kind: Type.Literal('table'), ...headings, ...tableFields }, strict);
const calculatorSchema = Type.Object(
  { kind: Type.Literal('calculator'), ...headings, ...calculatorFields },
  strict,
);

export type GeneratedTable = Static<typeof tableSchema>;
export type GeneratedCell = Static<typeof cellSchema>;
export type GeneratedColumn = Static<typeof columnSchema>;
export type GeneratedSlider = Static<typeof sliderSchema>;
export type GeneratedCalculator = Static<typeof calculatorSchema>;
export type GeneratedUISpec = GeneratedTable | GeneratedCalculator;
export type GeneratedView = NonNullable<GeneratedTable['view']>;

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function numberInRange(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_NUMBER;
}

function checkLabels(items: readonly { label: string; unit?: string }[]) {
  const labels = items.map((item) => item.label.trim());
  if (labels.some((label) => !label) || new Set(labels).size !== labels.length)
    throw Error('名称必须非空且不能重复。');
  if (items.some(({ unit }) => unit !== undefined && !unit.trim())) throw Error('单位不能为空。');
}

function cleanLabels<T extends { label: string; unit?: string }>(items: T[]): T[] {
  const normalized = items.map((item) => {
    const { unit } = item;
    if (!unit) return item;
    let label = item.label;
    const suffixes = [`(${unit})`, `（${unit}）`];
    for (
      let suffix = suffixes.find((candidate) => label.trimEnd().endsWith(candidate));
      suffix;
      suffix = suffixes.find((candidate) => label.trimEnd().endsWith(candidate))
    ) {
      const name = label.trimEnd().slice(0, -suffix.length).trimEnd();
      if (!name.trim()) break;
      label = name;
    }
    return label === item.label ? item : { ...item, label };
  });
  checkLabels(normalized);
  return normalized;
}

const numberToken = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const identifierToken = /^[A-Za-z][A-Za-z0-9_]*/;
type Formula = (values: readonly number[]) => number;

function combine(left: Formula, right: Formula, operator: string): Formula {
  return (values) => {
    const a = left(values);
    const b = right(values);
    switch (operator) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      // A zero divisor or a non-finite intermediate cannot produce a valid result.
      default:
        return b === 0 || !Number.isFinite(b) ? NaN : a / b;
    }
  };
}

/** Parse arithmetic against the card's slider IDs. Every executable operation is defined here. */
export function compileFormula(source: string, ids: readonly string[]): Formula {
  let offset = 0;
  function whitespace() {
    while (offset < source.length && /\s/.test(source[offset])) offset++;
  }
  function take(pattern: RegExp) {
    whitespace();
    const match = source.slice(offset).match(pattern)?.[0];
    if (match) offset += match.length;
    return match;
  }
  function atom(): Formula {
    if (take(/^\+/)) return atom();
    if (take(/^-/)) {
      const operand = atom();
      return (values) => -operand(values);
    }
    if (take(/^\(/)) {
      const value = expression();
      if (!take(/^\)/)) throw Error('算式括号不匹配。');
      return value;
    }
    const literal = take(numberToken);
    if (literal) {
      const value = Number(literal);
      if (!Number.isFinite(value)) throw Error('算式中存在无效数值。');
      return () => value;
    }
    const identifier = take(identifierToken);
    if (identifier) {
      const index = ids.indexOf(identifier);
      if (index < 0) throw Error(`算式使用了未定义的滑杆 ${identifier}。`);
      return (values) => values[index];
    }
    throw Error('算式只能使用数字、滑杆 ID、+ - * / 和括号。');
  }
  function product(): Formula {
    let left = atom();
    for (let operator = take(/^[*/]/); operator; operator = take(/^[*/]/))
      left = combine(left, atom(), operator);
    return left;
  }
  function expression(): Formula {
    let left = product();
    for (let operator = take(/^[+-]/); operator; operator = take(/^[+-]/))
      left = combine(left, product(), operator);
    return left;
  }
  const formula = expression();
  whitespace();
  if (offset !== source.length) throw Error('算式包含无法识别的内容。');
  return formula;
}

/** The range and its starting value must fit the same increment grid as the native slider. */
export function validSliderValue(slider: GeneratedSlider, value: unknown): value is number {
  if (!numberInRange(value) || value < slider.min || value > slider.max) return false;
  const steps = (value - slider.min) / slider.step;
  return Math.abs(steps - Math.round(steps)) < 1e-6;
}

export function validateGeneratedUI(input: unknown): GeneratedUISpec {
  if (!plainObject(input)) throw Error('交互界面必须为 JSON 对象。');
  const table = Check(tableSchema, input);
  const calculator = !table && Check(calculatorSchema, input);
  if (!table && !calculator) throw Error('交互界面的类型、字段或数据长度不符合约定。');
  // The shape is checked again when the persisted result is displayed.
  const card = input as GeneratedUISpec;
  if (!card.title.trim()) throw Error('交互界面标题不能为空。');
  if (JSON.stringify(card).length > MAX_GENERATED_UI_CHARS) throw Error('交互界面数据过长。');
  if (card.kind === 'table') {
    if (!card.columns.every(plainObject)) throw Error('表格列必须为 JSON 对象。');
    const columns = cleanLabels(card.columns);
    if (card.view && card.view !== 'table' && !card.columns.some((column) => column.type === 'number'))
      throw Error('图表至少需要一个数值列。');
    for (const row of card.rows) {
      if (row.length !== card.columns.length) throw Error('每行的值必须与列一一对应。');
      for (const [index, column] of card.columns.entries()) {
        const value = row[index];
        if (value !== null && (column.type === 'number' ? !numberInRange(value) : typeof value !== 'string'))
          throw Error(`表格列 ${column.label} 的值类型不符。`);
      }
    }
    return { ...card, columns };
  }
  if (!card.sliders.every(plainObject) || !card.metrics.every(plainObject))
    throw Error('滑杆和指标必须为 JSON 对象。');
  const sliders = cleanLabels(card.sliders);
  const metrics = cleanLabels(card.metrics);
  const ids = sliders.map((slider) => slider.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(id)))
    throw Error('滑杆 ID 必须是唯一的英文字母开头的标识符。');
  for (const slider of sliders) {
    const { min, max, step, value } = slider;
    const steps = (max - min) / step;
    if (
      ![min, max, step, value].every(numberInRange) ||
      min >= max ||
      step <= 0 ||
      min + step === min ||
      Math.round(steps) < 1 ||
      Math.round(steps) > 1_000_000 ||
      !validSliderValue(slider, max) ||
      !validSliderValue(slider, value) ||
      (slider.trial !== undefined && !validSliderValue(slider, slider.trial))
    )
      throw Error(`滑杆 ${slider.label} 的范围、步长、初始值或试算值无效。`);
  }
  if (card.trend) {
    if (!card.trend.every(plainObject)) throw Error('趋势点必须为 JSON 对象。');
    checkLabels(card.trend);
    const units = new Set<string>();
    for (const { value } of card.trend) {
      if (typeof value === 'string') {
        const slider = sliders.find(item => item.id === value);
        if (!slider) throw Error(`趋势图使用了未定义的滑杆 ${value}。`);
        units.add(slider.unit ?? '');
      } else if (value !== null && !numberInRange(value)) throw Error('趋势点数值无效。');
    }
    if (units.size !== 1) throw Error('趋势图应引用至少一个滑杆，引用的滑杆单位须一致。');
  }
  for (const metric of metrics) compileFormula(metric.formula, ids);
  return { ...card, sliders, metrics };
}

/** Historical tool content is untrusted, too. Invalid and oversized records are never rendered. */
export function readGeneratedUI(text: string): GeneratedUISpec | undefined {
  if (text.length > MAX_GENERATED_UI_CHARS) return undefined;
  try {
    return validateGeneratedUI(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function evaluateGeneratedCalculator(card: GeneratedCalculator, values: readonly number[]) {
  if (
    values.length !== card.sliders.length ||
    !card.sliders.every((slider, i) => validSliderValue(slider, values[i]))
  )
    return card.metrics.map(() => null);
  const ids = card.sliders.map((slider) => slider.id);
  return card.metrics.map(({ formula }) => {
    const value = compileFormula(formula, ids)(values);
    return Number.isFinite(value) ? value : null;
  });
}

export function formatGeneratedNumber(value: number, decimals?: number): string {
  if (decimals !== undefined && Math.abs(value) < 1e15)
    return value.toLocaleString('zh-CN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  if (value !== 0 && (Math.abs(value) < 1e-6 || Math.abs(value) >= 1e15))
    return Number(value.toPrecision(12)).toExponential();
  return value.toLocaleString('zh-CN', { maximumSignificantDigits: 15 });
}

export function generatedCellText(value: GeneratedCell) {
  if (value === null) return '—';
  return typeof value === 'number' ? formatGeneratedNumber(value) : value;
}

export function parseGeneratedNumber(text: string): number | undefined {
  const trimmed = text.trim();
  const unsigned = trimmed.replace(/^[+-]/, '');
  if (!unsigned || unsigned.match(numberToken)?.[0] !== unsigned) return undefined;
  const value = Number(trimmed);
  return numberInRange(value) ? value : undefined;
}

export interface GeneratedSort {
  column: number;
  direction: 'ascending' | 'descending';
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function visibleGeneratedRows(rows: GeneratedCell[][], query: string, sort?: GeneratedSort) {
  const normalized = query.trim().toLocaleLowerCase();
  const visible = rows.flatMap((row, index) =>
    !normalized ||
    row.some(
      (value) =>
        generatedCellText(value).toLocaleLowerCase().includes(normalized) ||
        String(value ?? '')
          .toLocaleLowerCase()
          .includes(normalized),
    )
      ? [index]
      : [],
  );
  if (!sort) return visible;
  const { column, direction } = sort;
  return visible.sort((a, b) => {
    const left = rows[a][column];
    const right = rows[b][column];
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const comparison =
      typeof left === 'number' && typeof right === 'number'
        ? left - right
        : collator.compare(String(left), String(right));
    return direction === 'ascending' ? comparison : -comparison;
  });
}

export function generatedTotals(
  columns: GeneratedColumn[],
  rows: GeneratedCell[][],
  selected: ReadonlySet<number>,
) {
  return columns.flatMap((column, index) => {
    if (column.type !== 'number') return [];
    const values = [...selected]
      .map((row) => rows[row][index])
      .filter((value): value is number => typeof value === 'number');
    return [
      {
        column,
        count: values.length,
        total: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
      },
    ];
  });
}

function withUnit(value: string, unit?: string) {
  return unit ? `${value} ${unit}` : value;
}

export function generatedTableDraft(
  card: GeneratedTable,
  rows: GeneratedCell[][],
  selected: ReadonlySet<number>,
  heading = `请基于「${card.title}」中我选择的 ${selected.size} 行数据继续分析。`,
) {
  const lines = [heading];
  for (const index of selected) {
    const entries = card.columns.map((column, i) => {
      const value = rows[index][i];
      return `${column.label}=${value === null ? '未知' : withUnit(generatedCellText(value), column.unit)}`;
    });
    lines.push(`- ${entries.join('，')}`);
  }
  const totals = generatedTotals(card.columns, rows, selected);
  if (selected.size && totals.length) {
    lines.push('数值列合计（仅计入已知值）');
    for (const { column, total, count } of totals)
      lines.push(
        `- ${column.label}=${total === null ? '未知' : withUnit(formatGeneratedNumber(total), column.unit)}${count < selected.size ? `（已知 ${count}/${selected.size} 行）` : ''}`,
      );
  }
  return lines.join('\n');
}

export function generatedCalculatorDraft(
  card: GeneratedCalculator,
  values: number[],
  heading = `请基于「${card.title}」的当前参数和计算结果继续分析。`,
) {
  const outcomes = evaluateGeneratedCalculator(card, values);
  const lines = [heading, '输入参数'];
  card.sliders.forEach((slider, index) =>
    lines.push(`- ${slider.label}=${withUnit(formatGeneratedNumber(values[index]), slider.unit)}`),
  );
  lines.push('测算结果');
  card.metrics.forEach((metric, index) => {
    const value = outcomes[index];
    lines.push(
      `- ${metric.label}=${value === null ? '不可计算' : withUnit(formatGeneratedNumber(value, metric.decimals), metric.unit)}`,
    );
  });
  return lines.join('\n');
}
