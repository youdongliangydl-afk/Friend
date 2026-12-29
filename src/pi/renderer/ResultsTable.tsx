import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { SourceRow } from '../delivery-source-rows';
import { deliveryTableSummary } from '../delivery-table-summary';
import { columnName } from './delivery-reader';
import { filterTable, tableTotal } from './read-table';
import { voiceTableHeader } from './voice-table';

interface Props {
  name: string;
  rows: SourceRow[];
  heading?: boolean;
  partial?: boolean;
  rowNumbers?: boolean;
  render?: (value: string) => ReactNode;
  onRow?: (row: SourceRow) => void;
  selected?: { row?: number; record?: number; columns?: number[] };
  changed?: Set<string>;
  viewport?: Ref<HTMLDivElement>;
}

export function ResultsTable({ name, rows, heading, partial, render, rowNumbers, onRow, selected, changed, viewport }: Props) {
  const [filter, setFilter] = useState('');
  const [column, setColumn] = useState(-1);
  const [override, setOverride] = useState<boolean>();
  const root = useRef<HTMLElement>(null);
  const { header, head, data, indices } = useMemo(() => {
    const fields = rows[0]?.fields;
    const first = override ?? heading ?? (rows.length > 1 && (!!voiceTableHeader(rows, rows[0]?.sheet) ||
      deliveryTableSummary({ rows, complete: true })?.header));
    const head = !fields && first ? rows[0] : undefined;
    const width = rows.reduce((n, row) => Math.max(n, row.cells.length), 0);
    const header = Array.from({ length: width }, (_, i) => (fields ?? head?.cells)?.[i] || columnName(i + 1));
    return { header, head, data: head ? rows.slice(1) : rows, indices: new Map(rows.map((r, i) => [r, i])) };
  }, [rows, heading, override]);
  const { visible, count, total, sums } = useMemo(() => filterTable(data, header, filter, column),
    [data, header, filter, column]);
  useLayoutEffect(() => {
    const scroll = root.current?.querySelector('.rt-scroll');
    if (scroll) scroll.scrollTop = 0;
  }, [filter, column, override]);
  const rowButton = (row: SourceRow) => onRow ? <button type="button" aria-label={'选择第 ' + row.row + ' 行'}
    onClick={() => onRow(row)}>{row.row}</button> : row.row;
  return <section className="rt-table" ref={root} data-lines={rowNumbers || undefined}>
    <div className="rt-tools">
      <small>只读</small>
      {heading === undefined && !rows[0]?.fields &&
        <label><input type="checkbox" checked={!!head} onChange={e => setOverride(e.target.checked)} />首行标题</label>}
      <select aria-label="筛选列" value={column} onChange={e => setColumn(Number(e.target.value))}>
        <option value={-1}>全部列</option>
        {header.map((label, index) => <option key={index} value={index}>{label}</option>)}
      </select>
      <input type="search" placeholder="筛选行" aria-label="筛选行" value={filter} onChange={e => setFilter(e.target.value)} />
    </div>
    <div className="rt-scroll fr-table-scroll" ref={viewport} tabIndex={0}>
      <table aria-label={name}>
        <thead><tr data-row-number={head?.row}>
          {rowNumbers && <th scope={head ? "row" : "col"}>{head ? rowButton(head) : '行号'}</th>}
          {header.map((cell, i) => <th scope="col" key={i} data-cell-changed={head && changed?.has('0:' + i) || undefined}>
            {render ? render(cell) : cell}
          </th>)}
        </tr></thead>
        <tbody>
          {visible.map(row => {
            const active = selected?.row === row.row && selected?.record === row.record;
            const index = indices.get(row)!;
            return <tr key={index} data-row-number={row.row} data-record-number={row.record}
              aria-selected={active} data-total={tableTotal(row) || undefined}>
              {rowNumbers && <th scope="row">{rowButton(row)}</th>}
              {row.cells.map((cell, i) => <td key={i}
                data-selected={active && selected?.columns?.includes(i + 1)}
                data-cell-changed={changed?.has(index + ':' + i) || undefined}>{render ? render(cell) : cell}</td>)}
            </tr>;
          })}
          {!visible.length && <tr><td colSpan={header.length + Number(!!rowNumbers)}>没有符合条件的行</td></tr>}
        </tbody>
        <tfoot><tr>
          {rowNumbers && <th>小计</th>}
          {sums.map((sum, i) => <td key={i}>
            {!rowNumbers && i === 0 ? '小计' + (sum ? ' ' + sum : '') : sum ?? '—'}
          </td>)}
        </tr></tfoot>
      </table>
    </div>
    <small role="status">当前 {count} / {total} 行 · {partial ? '仅统计预览片段' : '原始内容保持只读'}
      {data.length !== total && ' · 已排除原表合计行'}{sums.some(v => !v) && ' · — 表示未加总'}</small>
  </section>;
}
