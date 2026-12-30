import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { animateContext } from './context-animation';
import { contextMotion, type ContextMotionView } from './context-motion';
import { ContextDetails, contextReadings } from './ContextDetails';
import './context-usage.css';

function position(trigger: HTMLElement, panel: HTMLElement) {
  function place() {
    const anchor = trigger.getBoundingClientRect();
    const above = anchor.top - 4;
    const below = innerHeight - anchor.bottom - 4;
    const available = Math.max(above, below) - 10;
    panel.style.maxHeight = Math.max(64, available) + 'px';
    const width = panel.offsetWidth, height = panel.offsetHeight;
    const left = anchor.left + (anchor.width - width) / 2;
    panel.style.left = Math.max(10, Math.min(innerWidth - width - 10, left)) + 'px';
    panel.style.top = Math.max(10, above >= height + 10 || above >= below ? above - height : anchor.bottom + 4) + 'px';
  }
  place();
  const resize = new ResizeObserver(place);
  resize.observe(trigger);
  resize.observe(panel);
  if (trigger.parentElement) resize.observe(trigger.parentElement);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  return () => {
    resize.disconnect();
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
  };
}

type Props = {
  view: ContextMotionView;
  compactDisabled?: boolean;
  actions?: { advanced: () => void; compact?: () => Promise<unknown> };
};

export function ContextUsage({ view, compactDisabled, actions }: Props) {
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactError, setCompactError] = useState('');
  const compactInFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const id = useId();
  const surface = useRef<HTMLCanvasElement>(null);
  const animator = useRef<ReturnType<typeof animateContext>>(undefined);
  const { identity, working, compactedAt, limit, failed } = contextMotion(view);
  const { fraction, context, hit } = contextReadings(view.contextUsage);
  const value = hit === '未知' ? '—' : hit.slice(0, -1);

  useLayoutEffect(() => {
    if (!surface.current) return;
    const controller = animateContext(surface.current);
    animator.current = controller;
    return () => {
      controller?.dispose();
      animator.current = undefined;
    };
  }, []);

  const hot = open || hint;
  useLayoutEffect(() => {
    animator.current?.update({ identity, working, compactedAt, limit, failed, fraction, hot });
  }, [identity, working, compactedAt, limit, failed, fraction, hot]);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    const popup = open ? panel.current : hint ? tooltip.current : null;
    if (!anchor || !popup) return;
    // Keep the hint above the expanded draft, which is itself a popover.
    if (!open) popup.showPopover();
    const cleanup = position(anchor, popup);
    if (open) popup.querySelector('button')?.focus({ preventScroll: true });
    function dismissHint(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setHint(false);
    }
    if (!open) document.addEventListener('keydown', dismissHint, true);
    return () => {
      cleanup();
      document.removeEventListener('keydown', dismissHint, true);
      if (!open && popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [open, hint]);

  async function compact(button: HTMLButtonElement) {
    const run = actions?.compact;
    if (!run || compactDisabled || compactInFlight.current) return;
    compactInFlight.current = true;
    if (document.activeElement === button) {
      panel.current?.querySelector<HTMLButtonElement>('.cu-heading')?.focus({ preventScroll: true });
    }
    setCompacting(true);
    setCompactError('');
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setCompactError(message.replace(/^Error invoking remote method '[^']+': Error: /, '') || '压缩失败，请重试。');
    } finally {
      compactInFlight.current = false;
      setCompacting(false);
    }
  }

  return (
    <>
      <button type="button" ref={trigger} className="cu-ring" data-working={working || undefined}
        aria-label={`上下文窗口 ${context}，缓存命中率 ${hit}`} aria-haspopup="dialog"
        popoverTarget={id} aria-expanded={open} aria-controls={id}
        onPointerEnter={event => !open && event.pointerType !== 'touch' && setHint(true)} onPointerLeave={() => setHint(false)}
        onFocus={e => !open && e.currentTarget.matches(':focus-visible') && setHint(true)}
        onBlur={() => setHint(false)}>
        <canvas ref={surface} className="cu-aurora" width="48" height="48" aria-hidden="true" />
        {/* A measured fallback is visible while waiting for the first paint or without Canvas. */}
        <svg viewBox="0 0 34 34" width="34" height="34" aria-hidden="true" fill="none" strokeWidth="2.2">
          <circle cx="17" cy="17" r="15.5" className="cu-base" strokeDasharray={fraction === undefined ? '2 2' : undefined} />
          {!!fraction && <circle cx="17" cy="17" r="15.5" className="cu-arc" pathLength="100"
            stroke="currentColor" strokeLinecap="butt" strokeDasharray={`${fraction * 100} 100`} transform="rotate(-90 17 17)" />}
        </svg>
        <span className="cu-value" aria-hidden="true" data-wide={value.length > 4 || undefined}>{value}</span>
      </button>
      {typeof document !== 'undefined' && document.body?.nodeType === 1 && createPortal(
        <>
          {hint && !open && (
            <div className="cu-tip" role="tooltip" ref={tooltip} popover="manual">
              <span>上下文窗口</span><span>{context}</span>
              <span>缓存命中率</span><span>{hit}</span>
            </div>
          )}
          <div id={id} ref={panel} popover="auto" role="dialog" aria-label="上下文详情" className="cu-dialog"
            onToggle={event => {
              const visible = event.currentTarget.matches(':popover-open');
              setHint(false);
              setOpen(visible);
              if (visible) setCompactError('');
            }}
            onKeyDown={event => {
              if (event.key !== 'Escape') return;
              event.stopPropagation();
              event.preventDefault();
              event.currentTarget.hidePopover();
              trigger.current?.focus({ preventScroll: true });
            }}
            onBlur={event => {
              if (event.relatedTarget instanceof Node && event.relatedTarget !== trigger.current &&
                  !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.hidePopover();
            }}>
            {open && <>
              <ContextDetails usage={view.contextUsage} />
              {actions && <>
                <div className="cu-actions">
                  <button type="button" onClick={() => {
                    panel.current?.hidePopover();
                    actions.advanced();
                  }}>压缩设置</button>
                  <button type="button" disabled={compactDisabled || compacting || !actions.compact}
                    aria-busy={compacting || undefined}
                    onClick={event => void compact(event.currentTarget)}>立即压缩</button>
                </div>
                {compactError && <p className="cu-error" role="alert">{compactError}</p>}
              </>}
            </>}
          </div>
        </>,
        document.body,
      )}
    </>
  );
}
