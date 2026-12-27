import { useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { traceDeliveryNumber, type SourceHit, type SourceFocus } from '../delivery-source';
import type { DeliveryDocument } from '../delivery-view-contract';
import { columnName, sourceLocation } from './delivery-reader';

const labels = {
  matched: '本项复算一致',
  mismatch: '本项有差异',
  located: '找到相同数字',
  unknown: '依据不足',
};

type Locate = (hit: SourceHit) => void;

function EvidenceRows({ hits, documents, locate }: {
  hits: SourceHit[]; documents: DeliveryDocument[]; locate: Locate;
}) {
  return hits.map((hit, index) => {
    const doc = documents.find(d => d.version === hit.version && d.path === hit.path);
    if (!doc) return null;
    const where = [sourceLocation(hit), hit.cells.length > 1 && columnName(hit.column) + ' 列'].filter(Boolean).join(' · ');
    return (
      <button className="fr-hit" type="button" data-source-row={hit.row} key={index} onClick={() => locate(hit)}>
        <span>{doc.role === 'source' ? '来源' : '交付'} · {hit.path}</span>
        <strong>{where} <Icon name="forward" size={13} /></strong>
        <span className="fr-hit-cells">{hit.cells.map((cell, i) =>
          i + 1 === hit.column ? <mark key={i}>{cell}</mark> : <span key={i}>{cell}</span>)}</span>
      </button>
    );
  });
}

export function DeliveryAudit({ documents, number, focus, search, locate }: {
  documents: DeliveryDocument[]; number: string; focus?: SourceFocus; search: (value: string) => void; locate: Locate;
}) {
  const [draft, setDraft] = useState(number);
  const trace = useMemo(() => number ? traceDeliveryNumber(number, documents, focus) : undefined, [number, documents, focus]);
  return (
    <div className="fr-audit" data-delivery-audit data-status={trace?.status}>
      <form onSubmit={e => { e.preventDefault(); if (draft.trim()) search(draft.trim()); }}>
        <input aria-label="要核对的数字" placeholder="输入一个数字" maxLength={48} value={draft}
          onChange={e => setDraft(e.target.value)} />
        <button type="submit" className="fr-primary" disabled={!draft.trim()}>核对</button>
      </form>
      {focus?.row && <p>选中 {focus.path} · {sourceLocation({ ...focus, row: focus.row })} · {columnName(focus.column ?? 1)} 列</p>}
      {trace ? (
        <>
          <div className="fr-verdict">
            <span>{number}</span>
            <strong>{labels[trace.status]}</strong>
            <p>{trace.reason}</p>
          </div>
          {trace.checks.map((check, i) => (
            <details className="fr-check" key={i} open={check.status === 'mismatch' || i === 0}>
              <summary>{check.label} · {labels[check.status]}</summary>
              <div className="fr-calculation">
                <span>依据 <strong>{check.expected}</strong></span>
                <span>交付 <strong>{check.actual}</strong></span>
                <code>{check.expression}</code>
              </div>
              <EvidenceRows hits={check.sources} documents={documents} locate={locate} />
              <EvidenceRows hits={check.results} documents={documents} locate={locate} />
            </details>
          ))}
          {trace.hits.length > 0 && (
            <details className="fr-check" open={!trace.checks.length}>
              <summary>相同数字的原文位置 · {trace.hits.length}</summary>
              <EvidenceRows hits={trace.hits} documents={documents} locate={locate} />
            </details>
          )}
        </>
      ) : <p>点击正文或文件里的数字，也可以在这里输入。只核对本次交付保存的资料。</p>}
      {!!documents.length && <p>同一数字可能有不同含义。只有列出复算过程的项目才能判断是否一致。</p>}
    </div>
  );
}
