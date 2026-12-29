import type { SourceRow } from '../delivery-source-rows';

const totalLabel = /^(?:小计|合计|总计|总合计|总和|总额|总数|grand total|total|subtotal)$/iu;
const identifier = /编号|编码|号码|日期|年份|序号|邮编|电话|手机|条码|单价|均价|平均|比例|占比|比率|率$|%|\b(?:id|code|date|phone|year|zip|rate|average|price)\b/iu;

export function tableTotal(row: SourceRow) {
  return totalLabel.test(row.cells.find(v => v.trim())?.trim() ?? '');
}

// Add decimal literals exactly. Do not sum percentages, identifiers, mixed
// units, formulas, or numeric fragments of text such as dates and ranges.
function subtotal(rows: SourceRow[], column: number, name: string) {
  if (identifier.test(name)) return;
  let sum = 0n, scale = 0, unit: string | undefined;
  for (const row of rows) {
    const value = row.cells[column]?.trim();
    if (!value) continue;
    const match = /^([+\-−]?)(0|[1-9]\d{0,19}|[1-9]\d{0,2}(?:,\d{3}){1,6})(?:\.(\d{1,12}))?\s*(分钟|小时|天|秒|人|次|件|个|份|元|万元|千克|公斤|米|km|kg|h|min)?$/u.exec(value);
    if (!match) return;
    const [, sign, digits, fraction = '', suffix = ''] = match;
    if (unit !== undefined && unit !== suffix) return;
    unit = suffix;
    const next = Math.max(scale, fraction.length);
    const number = BigInt(digits.replaceAll(',', '') + fraction) * (sign && sign !== '+' ? -1n : 1n);
    sum = sum * 10n ** BigInt(next - scale) + number * 10n ** BigInt(next - fraction.length);
    scale = next;
  }
  if (unit === undefined) return;
  const digits = String(sum < 0 ? -sum : sum).padStart(scale + 1, '0');
  const value = scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits;
  return (sum < 0 ? '−' : '') + value + (unit && ' ' + unit);
}

export function filterTable(rows: SourceRow[], header: string[], filter: string, column = -1) {
  const needle = filter.trim().toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(needle);
  const data = rows.filter(row => !tableTotal(row));
  const visible = !needle ? rows : data.filter(row => column < 0 ? row.cells.some(matches) :
    matches(row.cells[column] ?? ''));
  const detail = needle ? visible : data;
  return {
    visible, total: data.length, count: detail.length,
    sums: header.map((name, i) => subtotal(detail, i, name)),
  };
}
