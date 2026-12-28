import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { PersonalVerificationEvidence } from '../personal-verification-contract';
import type { DeliveryView } from '../delivery-view-contract';
import type { ReaderEntry, Body } from './delivery-reader';
import { displayName } from './personal-matter-view';

export function lineLabel(lines?: number[]) {
  if (!lines?.length) return '';
  const ranges: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i];
    while (lines[i + 1] === lines[i] + 1) i++;
    ranges.push(first === lines[i] ? String(first) : first + '–' + lines[i]);
  }
  return '第 ' + ranges.join('、') + ' 行';
}

export function CopyText({ label, read }: { label: string; read: () => Promise<string> }) {
  const [state, setState] = useState<'pending' | 'done' | 'failed'>();
  async function copy(button: HTMLButtonElement) {
    setState('pending');
    try {
      const value = await read();
      if (!button.isConnected || !value) throw Error();
      await navigator.clipboard.writeText(value);
      setState('done');
    } catch { setState('failed'); }
  }
  return <button className="pa-copy-text" type="button" disabled={state === 'pending'} aria-live="polite"
    onClick={event => void copy(event.currentTarget)} onBlur={() => setState(undefined)}>
    <Icon name={state === 'done' ? 'check' : 'copy'} size={14}/>
    {state === 'done' ? '已复制' : state === 'failed' ? '复制失败，重试' : state === 'pending' ? '正在复制…' : label}
  </button>;
}

export function MaterialRow({ body, sources, decided, preview }: {
  body: Body;
  sources: PersonalVerificationEvidence[];
  decided: boolean;
  preview: (button: HTMLButtonElement) => void;
}) {
  const dispositions = new Set(sources.map(pin => pin.disposition));
  const status = decided && dispositions.size === 1 ? sources[0]?.disposition : undefined;
  const subjects = [...new Set(sources.map(pin => pin.subject).filter(Boolean))];
  return <article className="pa-material" data-disposition={status} data-delivery-body={body.version}>
    <div>
      <header>
        {status && <b>{status === 'adopted' ? '本次采纳' : '原草案 · 未采用'}</b>}
        {!status && <b>{subjects.join('、') || '核对材料'}</b>}
        {sources.map(pin => <small key={pin.version} data-disposition={decided ? pin.disposition : undefined}>
          {!status && decided && pin.disposition && <b>{pin.disposition === 'adopted' ? '本次采纳' : '原草案 · 未采用'}</b>}
          <Icon name="file" size={13}/>
          {[pin.label, lineLabel(pin.lines)].filter(Boolean).join(' · ')}</small>)}
      </header>
      <p>{body.text}</p>
    </div>
    <button type="button" data-preview-body onClick={event => preview(event.currentTarget)}>
      <Icon name="eye" size={15}/>查看原文
    </button>
  </article>;
}

export function SourceExcerpts({ documents }: Pick<DeliveryView, 'documents'>) {
  if (documents.length > 3) return null;
  return documents.map((doc, index) => doc.role === 'source' && !doc.earlier && doc.complete &&
    doc.rows.length > 0 && doc.rows.length <= 80 &&
    doc.rows.every(row => !row.sheet && !row.page && !row.record && row.cells.length === 1) ?
    <section className="pa-source-excerpt" key={index}>
      <header><Icon name="file" size={15}/><b title={doc.path}>{displayName(doc.path)}</b><small>{doc.reason ? '来源 · 只读' : '来源快照 · 只读'}</small></header>
      {doc.reason && <small>{doc.reason}</small>}
      {doc.rows.map(row => <p key={row.row}><span>{row.row}</span>{row.cells[0]}</p>)}
    </section> : null);
}

export async function readBody(entry: ReaderEntry, body: Body) {
  const { reportId, taskId, runId } = entry;
  const fresh = (await window.friendPi.deliveryView({reportId, taskId, runId})).body;
  if (!fresh || fresh.version !== body.version || fresh.text !== body.text) throw Error();
  return fresh.text;
}
