import { useLayoutEffect, useRef } from 'react';
import type { DeliveryContent, DeliveryDocument } from '../delivery-view-contract';
import type { SourceFocus, SourceHit, SourceRow } from '../delivery-source';
import { Icon } from '../../renderer/Icons';
import { columnName, priorDocument, sourceLocation, type Target } from './delivery-reader';
import { LinkedNumbers } from './DeliveryNumbers';

const rowsPerPage = 36;
export interface Position {
  index: number; page: number; sheet?: string; row?: number; record?: number; columns?: number[];
}

export function positionFor(doc: DeliveryDocument, index: number, hit?: SourceHit & { columns?: number[] }): Position {
  const sheet = hit?.sheet ?? doc.rows[0]?.sheet;
  if (!hit) return { index, page: 1, sheet };
  const offset = doc.rows.filter(r => r.sheet === sheet).findIndex(r => r.row === hit.row && r.record === hit.record);
  return { index, sheet, row: hit.row, record: hit.record, columns: hit.columns ?? [hit.column], page: hit.page ?? Math.floor(Math.max(0, offset) / rowsPerPage) + 1 };
}

function rowsOnPage(doc: DeliveryDocument, at: Position) {
  return doc.pageCount ? doc.rows.filter(row => row.page === at.page) :
    doc.rows.filter(row => row.sheet === at.sheet).slice((at.page - 1) * rowsPerPage, at.page * rowsPerPage);
}

export function fileTarget(doc: DeliveryDocument, at: Position): Target | undefined {
  if (!doc.complete || doc.role !== 'result') return;
  if (doc.pageCount) {
    if (!rowsOnPage(doc, at).some(r => r.cells.some(cell => cell.trim()))) return;
    return { kind: 'page', version: doc.version, page: at.page };
  }
  if (!at.row || doc.rows.filter(row => row.row === at.row && row.sheet === at.sheet).length !== 1) return;
  return { kind: 'row', version: doc.version, row: at.row, ...(at.sheet && { sheet: at.sheet }) };
}

export function DeliveryPageControls({ doc, at, move }: {
  doc: DeliveryDocument; at: Position; move: (next: Position) => void;
}) {
  const sheets = [...new Set(doc.rows.map(r => r.sheet).filter((sheet): sheet is string => !!sheet))];
  const count = doc.pageCount ?? Math.ceil(doc.rows.filter(row => row.sheet === at.sheet).length / rowsPerPage);
  const turn = (page: number) => move({ index: at.index, sheet: at.sheet, page });
  if (!sheets.length && count <= 1 && !doc.pageCount) return null;
  return (
    <div className="fr-navigation">
      {!!sheets.length && (
        <select aria-label="工作表" value={at.sheet} onChange={e => move({ index: at.index, page: 1, sheet: e.target.value })}>
          {sheets.map(sheet => <option key={sheet} value={sheet}>{sheet}</option>)}
        </select>
      )}
      {(count > 1 || doc.pageCount !== undefined) && (
        <div>
          <button type="button" aria-label="上一页" disabled={at.page <= 1} onClick={() => turn(at.page - 1)}>
            <Icon name="back" size={14} />
          </button>
          <select aria-label={doc.pageCount ? 'PDF 页码' : '行范围'} data-page-number={at.page}
            value={at.page} onChange={e => turn(Number(e.target.value))}>
            {Array.from({ length: count }, (_, i) => (
              <option key={i} value={i + 1}>
                {doc.pageCount ? '第 ' + (i + 1) + ' 页' : '第 ' + (i + 1) + ' 组'} / {count}
              </option>
            ))}
          </select>
          <button type="button" aria-label="下一页" disabled={at.page >= count} onClick={() => turn(at.page + 1)}>
            <Icon name="forward" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

// Compare only aligned cells on this page. Reflowed pages and inserted rows are
// shown as two separate snapshots without inferring which record moved.
function changedCells(rows: SourceRow[], before: SourceRow[]) {
  const changes = new Set<string>();
  if (rows.length !== before.length) return;
  for (const [i, row] of rows.entries()) {
    const old = before[i];
    if (row.row !== old.row || row.page !== old.page || row.sheet !== old.sheet ||
        row.record !== old.record || row.cells.length !== old.cells.length ||
        JSON.stringify(row.fields) !== JSON.stringify(old.fields)) return;
    row.cells.forEach((cell, col) => {
      if (cell !== old.cells[col]) changes.add(i + ':' + col);
    });
  }
  return changes;
}

export function sourceTable(doc: DeliveryDocument, at: Position) {
  return doc.role === 'source' && !doc.pageCount && (!!at.sheet || /\.(?:csv|tsv|xlsx)$/i.test(doc.path) ||
    rowsOnPage(doc, at).some(row => row.cells.length > 1));
}

function PreviewRows({ rows, doc, at, move, inspect, changes, originalRows }: {
  rows: SourceRow[]; doc: DeliveryDocument; at: Position; changes?: Set<string>;
  originalRows?: boolean;
  move?: (next: Position) => void; inspect?: (number: string, focus: SourceFocus) => void;
}) {
  const table = !doc.pageCount && (!!at.sheet || /\.(?:csv|tsv|xlsx)$/i.test(doc.path) || rows.some(r => r.cells.length > 1));
  const columns = rows.reduce((max, row) => Math.max(max, row.cells.length), 1);
  if (!rows.length || !rows.some(r => r.cells.some(cell => cell.trim()))) {
    return <p className="fr-empty">{doc.pageCount ? '本页没有可提取的文字。请打开原件查看，未进行 OCR。' : '没有可预览的行。'}</p>;
  }
  return (
    <table className={table ? 'fr-grid' : 'fr-lines'} aria-label={doc.path}>
      {table && <thead>
        <tr><th scope="col">{originalRows ? '原行号' : '行'}</th>{Array.from({ length: columns }, (_, i) =>
          <th key={i} scope="col">{rows[0].fields?.[i] || columnName(i + 1)}</th>)}</tr>
      </thead>}
      <tbody>
        {rows.map((row, index) => (
          <tr key={index} data-row-number={row.row} data-record-number={row.record} aria-selected={at.row === row.row && at.record === row.record}>
            <th scope="row">{move && !doc.pageCount ? (
              <button type="button" aria-label={'选择' + sourceLocation(row)} title={sourceLocation(row)} aria-pressed={at.row === row.row && at.record === row.record}
                onClick={() => move({ ...at, row: row.row, record: row.record, columns: undefined })}>{row.row}</button>
            ) : row.row}</th>
            {row.cells.map((cell, i) => (
              <td key={i} data-cell-changed={changes?.has(index + ':' + i) || undefined}
                data-selected={at.row === row.row && at.record === row.record && at.columns?.includes(i + 1)}>
                {!inspect || doc.role === 'source' || !/\d/.test(cell) || /^\s*=/.test(cell) ? cell :
                  <LinkedNumbers text={cell} inspect={number => inspect(number, {
                    version: doc.version, path: doc.path, row: row.row, record: row.record, column: i + 1, sheet: row.sheet, page: row.page,
                  })} />}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function DeliveryDocumentPage({ doc, at, move, inspect, previous, sourceToolbar }: {
  doc: DeliveryDocument; at: Position; move: (next: Position) => void;
  sourceToolbar?: boolean;
  inspect: (number: string, focus: SourceFocus) => void; previous?: DeliveryContent;
}) {
  const root = useRef<HTMLDivElement>(null);
  const old = previous && priorDocument(previous, doc);
  const rows = rowsOnPage(doc, at);
  const before = old ? rowsOnPage(old, at) : [];
  const changes = old?.complete && doc.complete ? changedCells(rows, before) : undefined;
  useLayoutEffect(() => {
    const target = root.current?.querySelector('[data-selected=true]');
    target?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [at]);
  return (
    <>
      {doc.reason && <p className="fr-warning">{doc.reason}</p>}
      <div className="fr-paper" ref={root}>
        {!sourceToolbar && <header>
          <span>{doc.earlier ? '前轮读取' : doc.role === 'source' ? '来源快照' : '交付快照'}</span>
          <span>{doc.pageCount ? '第 ' + at.page + ' 页 · 提取文字' : at.sheet || '按原始行号显示'}</span>
        </header>}
        <div className="fr-table-scroll" tabIndex={0}>
          <PreviewRows rows={rows} changes={changes} doc={doc} at={at} move={move} inspect={inspect} originalRows={sourceToolbar} />
        </div>
      </div>
      {old && (
        <details className="fr-before" data-previous-version={old.version}>
          <summary>对照上版 · {old.path}</summary>
          {!!changes?.size && <p className="fr-differences">本页有 {changes.size} 处内容与上版同一位置不同。</p>}
          {old.reason && <p>{old.reason}</p>}
          <div className="fr-table-scroll" tabIndex={0}>
            <PreviewRows rows={before} changes={changes} doc={old} at={at} />
          </div>
        </details>
      )}
    </>
  );
}
