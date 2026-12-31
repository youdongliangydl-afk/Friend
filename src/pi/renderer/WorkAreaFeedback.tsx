import { useEffect, useEffectEvent, useRef, useState, type PointerEvent } from 'react';
import { pageAreaCommentLimit } from './page-area-reference';
import { areaBox, areaPoint, type AreaEdit } from './work-area-model';
import './work-area-feedback.css';

export function AreaIcon() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none">
    <path d="M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
  </svg>;
}
type EditProps = { area: AreaEdit; change: (next: AreaEdit) => void; busy: boolean };

export function AreaOverlay({area, change, busy}: EditProps) {
  const overlay = useRef<HTMLDivElement>(null);
  const origin = useRef<{ x: number; y: number; pointer: number } | undefined>(undefined);
  const [drawing, draw] = useState<AreaEdit['selected']>();
  const point = (event: PointerEvent<HTMLDivElement>) =>
    areaPoint(event.currentTarget.getBoundingClientRect(), area, event.clientX, event.clientY);
  function stop() {
    origin.current = undefined;
    draw(undefined);
  }
  // A scroll position requires a fresh sandbox. Coalesce wheel events while
  // dragging the trackpad and always apply them to the latest opinion/selection.
  const move = useEffectEvent((dx: number, dy: number) => {
    if (busy || origin.current) return;
    const offset = (n: number) => Math.max(0, Math.min(1_000_000, Math.round(n)));
    const scrollX = offset(area.scrollX + dx);
    const scrollY = offset(area.scrollY + dy);
    if (scrollX !== area.scrollX || scrollY !== area.scrollY) change({ ...area, scrollX, scrollY });
  });
  useEffect(() => {
    const layer = overlay.current!;
    let dx = 0, dy = 0, tick = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      if (origin.current) return;
      const unit = event.deltaMode === 2 ? area.viewportHeight : event.deltaMode === 1 ? 16 : 1;
      dx += unit * (event.shiftKey ? event.deltaY : event.deltaX);
      dy += unit * (event.shiftKey ? 0 : event.deltaY);
      if (!tick) tick = requestAnimationFrame(() => {
        move(dx, dy);
        dx = dy = tick = 0;
      });
    };
    layer.addEventListener('wheel', wheel, { passive: false });
    return () => {
      layer.removeEventListener('wheel', wheel);
      cancelAnimationFrame(tick);
    };
  }, [area.viewportHeight]);
  const box = drawing ?? area.selected;
  return <div ref={overlay} className="work-area-overlay" data-inactive={area.stale || busy || undefined}
    onPointerDown={event => {
      if (busy || area.stale || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      origin.current = { ...point(event), pointer: event.pointerId };
    }}
    onPointerMove={event => {
      const start = origin.current;
      if (start?.pointer === event.pointerId) draw(areaBox(start, point(event), area));
    }}
    onPointerCancel={stop}
    onLostPointerCapture={stop}
    onPointerUp={event => {
      const start = origin.current;
      if (start?.pointer !== event.pointerId) return;
      const selected = areaBox(start, point(event), area);
      stop();
      if (selected && !area.stale && !busy) change({ ...area, selected });
    }}>
    {box && <div className="work-area-rect" data-drawing={!!drawing || undefined} style={{
      left: (box.x + box.scrollX - area.scrollX) / area.viewportWidth * 100 + '%',
      top: (box.y + box.scrollY - area.scrollY) / area.viewportHeight * 100 + '%',
      width: box.width / area.viewportWidth * 100 + '%',
      height: box.height / area.viewportHeight * 100 + '%',
    }}><i/><i/><i/><i/></div>}
  </div>;
}

export function AreaPanel({ area, change, busy, cancel, submit, error }: EditProps & {
  cancel: () => void; submit: () => void; error?: string;
}) {
  return <aside className="work-area-panel" aria-label="区域反馈">
    <div><AreaIcon/><strong>框选反馈</strong>
      <button type="button" aria-label="取消框选" disabled={busy} onClick={cancel}>×</button>
    </div>
    {area.stale ? <p role="status" className="work-area-stale">文件已更新，请重新框选。</p>
      : area.selected ? <p role="status" className="work-area-picked">已框选区域<span>{area.viewportWidth} px</span></p>
      : <p>拖动框住要反馈的区域。</p>}
    {(area.stale || area.selected || area.comment || area.id) && <>
      <label>修改意见
        <textarea aria-label="修改意见" rows={4} value={area.comment} disabled={busy}
          maxLength={pageAreaCommentLimit} onChange={e => change({ ...area, comment: e.target.value })}/>
      </label>
      {error && <p role="alert">{error}</p>}
      {area.stale ? <button type="button" disabled={busy} onClick={() => change({ ...area, stale: false })}>重新框选</button>
        : <button type="button" disabled={busy || !area.selected || !area.comment.trim()} onClick={submit}>加入草稿</button>}
    </>}
  </aside>;
}
