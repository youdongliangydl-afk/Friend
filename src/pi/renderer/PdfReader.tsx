import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { WorkPdfPage } from '../shared';
import { PDF_VERIFICATION_MAX_PAGES } from '../verification-receipt';
import { deliveryReadingPage, rememberDeliveryPage } from './delivery-reading-position';

export function turnPdf(event: KeyboardEvent, page: number, count: number, move: (next: number) => void) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing ||
      (event.target as HTMLElement).closest('select, input, textarea, [contenteditable], .fr-rework')) return;
  const delta = event.key === 'ArrowRight' || event.key === 'PageDown' ? 1 :
    event.key === 'ArrowLeft' || event.key === 'PageUp' ? -1 : 0;
  if (!delta) return;
  event.preventDefault();
  const next = page + delta;
  if (next >= 1 && next <= Math.min(count, PDF_VERIFICATION_MAX_PAGES)) move(next);
}

export function PdfSpread({ page, count, move, thumbnails, titles, children }: {
  page: number; count: number; move: (page: number) => void; thumbnails?: Record<number, string>;
  titles?: string[]; children: ReactNode;
}) {
  const rail = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    rail.current?.querySelector<HTMLElement>('[aria-current=page]')?.scrollIntoView({block:'nearest', inline:'nearest'});
  }, [page]);
  return <div className="pdf-spread">
    <nav ref={rail} aria-label="PDF 缩略图">
      {Array.from({length: Math.min(count, PDF_VERIFICATION_MAX_PAGES)}, (_, i) => {
        const number = i + 1;
        const preview = thumbnails?.[number];
        const title = titles?.[i]?.trim().slice(0, 42);
        return <button key={number} type="button" aria-current={page === number ? 'page' : undefined}
          aria-label={'转到第 ' + number + ' 页'} title={title} onClick={() => move(number)}>
          {preview?.startsWith('data:image/png;base64,') ? <img src={preview} alt="" /> :
            <span className="pdf-fallback">{title || '第 ' + number + ' 页'}</span>}
          <small>{number} {title}</small>
        </button>;
      })}
    </nav>
    {children}
  </div>;
}

type WorkTarget = { sessionId: string; path: string; version?: string; hash?: string; initial?: number };
export function WorkPdfDialog({ sessionId, path, version, hash, initial, close }: WorkTarget & {close: () => void}) {
  const node = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(() => initial ??
    deliveryReadingPage('workspace', sessionId, {path, version: version ?? hash}) ?? 1);
  const [current, setCurrent] = useState<WorkPdfPage>();
  const [strip, setStrip] = useState<Record<number, string>>();
  const [failure, setFailure] = useState(false);
  const [retry, setRetry] = useState(0);
  const revision = useRef(hash);
  const [count, setCount] = useState(0);
  const [zoom, setZoom] = useState('100%');
  const title = path.split('/').at(-1);
  const limit = Math.min(count, PDF_VERIFICATION_MAX_PAGES);
  const turn = (n: number) => {
    if (n > 0 && n <= limit && n !== page) {
      setCurrent(undefined);
      setPage(n);
    }
  };
  useLayoutEffect(() => {
    const dialog = node.current!;
    const from = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (from instanceof HTMLElement && from.isConnected) from.focus({preventScroll:true});
    };
  }, []);
  useEffect(() => {
    let live = true;
    const pinned = revision.current;
    setFailure(false);
    window.friendPi.workPdfPage(sessionId, { path, version, page, hash:pinned, thumbnails:!strip })
      .then(result => {
        if (!live) return;
        if (!result.hash || (pinned && result.hash !== pinned) || page !== result.page ||
            !result.data.startsWith('data:image/png;base64,')) throw Error();
        revision.current = result.hash;
        if (result.thumbnails) setStrip(result.thumbnails);
        setCount(result.pageCount);
        const saved = !initial && !version && !pinned &&
          deliveryReadingPage('workspace', sessionId, {path, version:result.hash});
        if (saved && saved !== page && saved <= Math.min(result.pageCount, PDF_VERIFICATION_MAX_PAGES)) setPage(saved);
        else setCurrent(result);
      }).catch(() => {
        if (live) { setFailure(true); setCurrent(undefined); setStrip(undefined); setCount(0); }
      });
    return () => { live = false; };
  }, [sessionId, path, version, page, retry, initial]);
  return <dialog ref={node} className="pdf-reader" aria-label={'预览 ' + title}
    onCancel={e => {e.preventDefault();close()}}
    onKeyDown={e => {e.stopPropagation(); turnPdf(e, page, count, turn)}}>
    <header><Icon name="file" size={17} /><strong title={path}>{title}</strong>
      <small>{version ? '交付快照' : '原始文件'} · 只读</small>
      <button type="button" aria-label="关闭预览" onClick={close}>×</button>
    </header>
    {failure ? <section role="alert">
      <p>无法核对这版 PDF。请检查查看权限、文件是否完整或已更新。</p>
      <button type="button" onClick={() => setRetry(value => value + 1)}>重新读取</button>
    </section> : <PdfSpread page={page} count={count} thumbnails={strip} move={turn}>
      <div className="pdf-sheet" key={page} tabIndex={0}>
        {current ? <img alt={title + ' 第 ' + page + ' 页'} src={current.data} style={{width:zoom}}
          onLoad={() => rememberDeliveryPage('workspace', sessionId, {path, version:version ?? current.hash}, page, count)}
          onError={() => { setCurrent(undefined); setStrip(undefined); setFailure(true); }} /> :
          <p role="status">正在读取第 {page} 页…</p>}
      </div>
    </PdfSpread>}
    {count > 0 && !failure && <footer>
      <select aria-label="缩放" value={zoom} onChange={e => setZoom(e.target.value)}>
        <option value="100%">适合宽度</option>
        <option>125%</option><option>150%</option><option>200%</option>
      </select>
      <button type="button" disabled={page <= 1} onClick={() => turn(page - 1)}><Icon name="back" size={14} /> 上一页</button>
      <span role="status">第 {page} / {count} 页</span>
      <button type="button" disabled={page >= limit} onClick={() => turn(page + 1)}>下一页 <Icon name="forward" size={14} /></button>
      {limit < count && <small>仅预览前 {limit} 页</small>}
    </footer>}
  </dialog>;
}

export function useWorkPdf(sessionId?: string, workspace?: string) {
  const [request, setRequest] = useState<WorkTarget>();
  useLayoutEffect(() => setRequest(undefined), [sessionId, workspace]);
  const open = (id:string, path:string, version?:string) => {
    if (!sessionId || id !== sessionId || !/\.pdf$/iu.test(path)) return false;
    setRequest({sessionId, path, version});
    return true;
  };
  return [request && request.sessionId === sessionId &&
    <WorkPdfDialog {...request} close={() => setRequest(undefined)}/>, open] as const;
}
