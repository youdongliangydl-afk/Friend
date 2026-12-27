import { useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  traceDeliveryNumber, type DeliveryTrace, type SourceCheck, type SourceHit, type SourceFocus,
} from '../delivery-source';
import type { DeliveryDocument } from '../delivery-view-contract';
import { columnName, singleResultValue, sourceLocation, type EvidenceRow } from './delivery-reader';

const labels = {
  matched: '本项复算一致',
  mismatch: '本项有差异',
  located: '找到相同数字',
  unknown: '依据不足',
};

type Locate = (hit: EvidenceRow) => void;
const rowKey = (hit: SourceFocus) =>
  JSON.stringify([hit.version, hit.path, hit.page, hit.sheet, hit.row, hit.record]);
const cellKey = (hit: SourceFocus) => JSON.stringify([rowKey(hit), hit.column]);
const mismatch = (check: SourceCheck) => check.status === 'mismatch';

function mergeRows(hits: SourceHit[]) {
  const rows = new Map<string, EvidenceRow>();
  for (const hit of hits) {
    const key = rowKey(hit);
    const row = rows.get(key);
    if (!row) rows.set(key, { ...hit, columns: [hit.column] });
    else if (!row.columns.includes(hit.column)) row.columns.push(hit.column);
  }
  return [...rows.values()];
}

/** Select by the original output cell, never by the first matching amount or a label.
 * A declared total has the same detail cells as its column check plus the footer.
 * The trace owns every expression and verdict. This changes their reading order only. */
function auditOrder(trace: DeliveryTrace, focus?: SourceFocus) {
  const { checks, hits } = trace;
  const output = new Set(checks.flatMap(check => check.results.map(cellKey)));
  const anchors = hits.map(cellKey).filter(key => output.has(key) && (!focus || cellKey(focus) === key));
  const selected = anchors.length === 1 ? anchors[0] : undefined;
  const implicit = checks.find(check => check.kind === 'implicit-total');
  const footer = selected ? checks.find(c =>
    c.kind === 'result-total' && cellKey(c.results.at(-1)!) === selected) : undefined;
  const detailKeys = footer?.results.slice(0, -1).map(cellKey);
  const sum = detailKeys && checks.find(check => check.kind === 'column-total' &&
    check.results.length === detailKeys.length && check.results.every((cell, i) => cellKey(cell) === detailKeys[i]));
  const chosen = new Set(sum && footer ? detailKeys : selected ? [selected] : []);
  const related = checks.filter(check => check.kind === 'detail' &&
    chosen.has(cellKey(check.results[0])));
  const main = implicit ? [implicit] : related.length ? related : checks.filter(mismatch);
  if (!main.length && checks.length) main.push(checks.find(c => c.results.length > 1) ?? checks[0]);
  const other = checks.filter(check => !main.includes(check) && (!sum || (check !== sum && check !== footer)));
  const differencesFirst = (a: SourceCheck, b: SourceCheck) => Number(mismatch(b)) - Number(mismatch(a));
  return { main: main.sort(differencesFirst), other: other.sort(differencesFirst), sum, footer: sum && footer };
}

function EvidenceRows({ hits, documents, locate, compact }: {
  hits: SourceHit[]; documents: DeliveryDocument[]; locate: Locate; compact?: boolean;
}) {
  return mergeRows(hits).map(hit => {
    const doc = documents.find(d => d.version === hit.version && d.path === hit.path);
    if (!doc) return null;
    const columns = hit.columns.map(columnName).join('、');
    const where = [sourceLocation(hit), hit.cells.length > 1 && columns + ' 列'].filter(Boolean).join(' · ');
    const file = (doc.role === 'source' ? '来源' : '交付') + ' · ' + hit.path;
    return (
      <button className="fr-hit" type="button" data-source-row={hit.row} key={rowKey(hit)}
        title={file + ' · ' + where} onClick={() => locate(hit)}>
        <span>{file}</span>
        <strong>{where} <Icon name="forward" size={13} /></strong>
        {!compact && <span className="fr-hit-cells">{hit.cells.map((cell, i) =>
          hit.columns.includes(i + 1) ? <mark key={i}>{cell}</mark> : <span key={i}>{cell}</span>)}</span>}
      </button>
    );
  });
}

function Check({ check, documents, locate }: { check: SourceCheck; documents: DeliveryDocument[]; locate: Locate }) {
  if (check.kind === 'possible-total') return (
    <article className="fr-check" data-check={check.status}>
      <header><strong>{check.label}</strong><span>计算所用的行</span></header>
      <div className="fr-locations">
        <EvidenceRows hits={check.sources} documents={documents} locate={locate}/>
      </div>
    </article>
  );
  const compact = check.results.length === 1 && check.sources.length <= 2;
  const actualLabel = {
    'source-total': '原表填写值',
    'result-total': '交付表填写值',
    'column-total': '交付表复算',
    'implicit-total': '交付表复算',
    detail: '交付',
  }[check.kind];
  return (
    <article className="fr-check" data-check={check.status}>
      <header><strong>{check.label}</strong><span>{labels[check.status]}</span></header>
      <div className="fr-calculation">
        <span>依据 <b>{check.expression}</b></span>
        <span>{actualLabel} <b>{check.actual}</b></span>
      </div>
      <div className="fr-locations">
        <EvidenceRows hits={[...check.sources, ...check.results]} documents={documents} locate={locate} compact={compact} />
      </div>
    </article>
  );
}

function AuditResult({ trace, documents, focus, number, locate }: {
  trace: DeliveryTrace; documents: DeliveryDocument[]; focus?: SourceFocus; number: string; locate: Locate;
}) {
  const { main, other, sum, footer } = auditOrder(trace, focus);
  const wrong = main.filter(mismatch).length;
  const more = other.filter(mismatch).length;
  const candidate = trace.checks.length === 1 && main[0]?.kind === 'possible-total' ? main[0] : undefined;
  const outputs = documents.filter(doc => doc.role === 'result' &&
    (!focus || (focus.path === doc.path && focus.version === doc.version)));
  const saved = candidate && outputs.length === 1 && singleResultValue(outputs[0]) === number ? outputs[0] : undefined;
  const originals = new Map<string, SourceHit>();
  for (const point of [...main.flatMap(check => check.sources), ...trace.hits]) {
    const source = documents.find(d => d.role === 'source' && d.version === point.version && d.path === point.path);
    if (source && !originals.has(source.version)) originals.set(source.version, point);
  }
  let heading = labels[trace.status];
  if (candidate) heading = saved ? '合计与交付值相同' : '原表能算出这个合计';
  else if (sum && footer) {
    if (mismatch(footer)) heading = '交付表的合计与明细之和不同';
    else if (mismatch(sum)) heading = '原表与交付表的合计不同';
    else if (wrong) heading = '合计一致，' + wrong + ' 行明细有差异';
    else heading = more ? '合计一致，其他项目有差异' : '合计与明细一致';
  }
  return (
    <>
      <div className="fr-verdict" role="status">
        <span>{number}</span>
        <strong>{heading}</strong>
        {candidate ? (
          <>
            <div className="fr-equation fr-total">{candidate.expression}</div>
            <p>{saved ? '与本版 ' + saved.path + ' 中的数字相符。' : '只按原表计算，未验证交付值。'}
              缺少交付明细，未逐行核对。</p>
          </>
        ) : sum && footer ? (
          <div className="fr-equation">
            {sum.expression.split('，').map((term, i) => <div key={i}>{term}</div>)}
            {mismatch(footer) && <div>交付表填报 {footer.actual}，明细加总 {footer.expected}</div>}
          </div>
        ) : <p>{trace.reason}</p>}
      </div>
      {[...originals.values()].map(hit => (
        <button type="button" className="fr-original" data-delivery-source key={hit.version}
          onClick={() => locate({ ...hit, columns: [hit.column] })}>
          <Icon name="file" size={16}/><span>{hit.path}</span>
          <strong>{hit.cells.length > 1 ? '查看原表' : '查看来源'}<Icon name="forward" size={13}/></strong>
        </button>
      ))}
      {main.map((check, i) => <Check key={i} check={check} documents={documents} locate={locate} />)}
      {other.length > 0 && (
        <details className="fr-more" open={more > 0}>
          <summary>其他核对项 · {other.length}{more > 0 && '，其中 ' + more + ' 项有差异'}</summary>
          {other.map((check, i) => (
            <details key={i} open={mismatch(check)}>
              <summary>{check.label} · {labels[check.status]}</summary>
              <Check check={check} documents={documents} locate={locate} />
            </details>
          ))}
        </details>
      )}
      {trace.hits.length > 0 && (
        <details className="fr-more" open={!trace.checks.length}>
          <summary>相同数字的原文位置 · {trace.hits.length}</summary>
          <EvidenceRows hits={trace.hits} documents={documents} locate={locate} />
        </details>
      )}
    </>
  );
}

export function DeliveryAudit({ documents, number, focus, search, locate }: {
  documents: DeliveryDocument[]; number: string; focus?: SourceFocus; search: (value: string) => void; locate: Locate;
}) {
  const [draft, setDraft] = useState(number);
  const current = useMemo(() => documents.filter(d => !d.earlier), [documents]);
  const trace = useMemo(() => number ? traceDeliveryNumber(number, current, focus) : undefined, [number, current, focus]);
  const inputs = current.filter(d => d.role === 'source');
  const gap = !inputs.length ? documents.some(d => d.earlier)
    ? '只有前轮读取的资料，本次没有重读，不能用来复算。'
    : '没有本次可用的原表，无法独立复算。'
    : inputs.some(d => !d.complete) ? '原表提取不完整，以下仅供定位。' : undefined;
  return (
    <div className="fr-audit" data-delivery-audit data-status={trace?.status}>
      <form onSubmit={e => { e.preventDefault(); if (draft.trim()) search(draft.trim()); }}>
        <input aria-label="要核对的数字" placeholder="输入一个数字" maxLength={48} value={draft}
          onChange={e => setDraft(e.target.value)} />
        <button type="submit" className="fr-primary" disabled={!draft.trim()}>核对</button>
      </form>
      {focus?.row && <p>选中 {focus.path} · {sourceLocation({ ...focus, row: focus.row })} · {columnName(focus.column ?? 1)} 列</p>}
      {gap && <p className="fr-warning" data-delivery-gap>{gap}</p>}
      {trace ? <AuditResult trace={trace} documents={current} focus={focus} number={number} locate={locate} /> :
        <p>点击正文或文件里的数字，也可以在这里输入。只核对本次交付保存的资料。</p>}
      {!!documents.length && <p>核对仅限本次保存的版本和所列字段。同一数字可能有不同含义。</p>}
    </div>
  );
}
