import type { SourceRows } from './delivery-source-rows';

/** Display metadata, never a numeric check. No assumptions about missing rows,
 * duplicate group names, subtotals or a headerless list of values. */
export function deliveryTableSummary({ rows, complete }: SourceRows) {
  if (!complete || !rows.length) return;
  const header = rows[0].cells.map(value => value.trim());
  const last = rows.at(-1)!;
  const total = rows.length > 1 && /^(合计|总计|总合计|总额|总数|grand total|total)$/iu.test(last.cells[0]?.trim());
  const group = /^(组别|分组|小组|组名|组|group|group name)$/iu.test(header[0]);
  const hasHeader = header.length > 1 && header.every(Boolean) && new Set(header).size === header.length &&
    (group || header.some((value, col) => /\p{L}/u.test(value) && rows.slice(1, 6).some(row =>
      /^[+-]?\d+(?:\.\d+)?%?$/u.test(row.cells[col]?.trim()))));
  const details = rows.slice(hasHeader ? 1 : 0, total ? -1 : undefined);
  const names = details.map(row => row.cells[0]?.trim());
  const grouped = hasHeader && group && names.every(Boolean) && new Set(names).size === names.length;
  const label = details.length + (grouped ? ' 组明细' : hasHeader ? ' 行明细' : ' 行') + (total ? ' · 1 行合计' : '');
  return { label, header: hasHeader, totalRow: total ? last.row : undefined };
}
