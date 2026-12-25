import { useCallback, useLayoutEffect, useId, useRef, useState } from 'react';
import { LivingToolbar } from './LivingToolbar';
import { WidgetReview } from './WidgetReview';
import type { WidgetSpec, WidgetReviewResult } from '../widget';
import { WidgetFrame, type WidgetCapture } from './WidgetFrame';
import './living-card.css';

interface FrameState {
  error?: string;
  hasSVG?: boolean;
  ready: boolean;
}

export function LivingCard({
  spec,
  review,
  sessionId,
  messageId,
  onDraft,
  onEdit,
}: {
  spec: WidgetSpec;
  review?: WidgetReviewResult;
  sessionId: string;
  messageId: string;
  onDraft?: (text: string) => void;
  onEdit: (parameters: string) => void;
}) {
  const storageKey = sessionId + ':' + messageId;
  const capture = useRef<WidgetCapture['current']>(null);
  const [save, setSave] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    if (!save) return;
    const timer = window.setTimeout(() => setSave(''), error ? 5000 : 1900);
    return () => window.clearTimeout(timer);
  }, [save, error]);
  async function act(kind: 'copy' | 'png' | 'svg' | 'html' | 'edit' | 'follow') {
    if (!capture.current || busy) return;
    setBusy(true);
    setError(false);
    setSave('');
    try {
      const format = kind === 'copy' || kind === 'png' ? 'png' : kind === 'svg' ? 'svg' : 'controls';
      const data = await capture.current(format);
      if (kind === 'edit' || kind === 'follow') {
        if (expanded) setExpanded(false);
        const selection = data.selection?.trim() ?? '';
        if (kind === 'edit') onEdit(selection);
        else
          onDraft?.(
            '请基于「' + spec.title + '」的当前参数继续分析。' + (selection ? '\n当前选项：' + selection : ''),
          );
        return;
      }
      const { canceled } = await window.friendPi.exportWidget(
        sessionId,
        messageId,
        kind === 'html' ? data.values : data.image,
        kind,
      );
      if (!canceled) setSave(kind === 'copy' ? '已复制图片' : '已保存');
    } catch (e) {
      setError(true);
      setSave(
        e instanceof Error && !e.message.includes('Error:')
          ? e.message
          : kind === 'svg'
            ? '无法导出此图形，请尝试 PNG'
            : '操作失败，请重试',
      );
    } finally {
      setBusy(false);
    }
  }
  const [expanded, setExpanded] = useState(false);
  const [reset, setReset] = useState(0);
  const [frameState, setFrameState] = useState<FrameState>({ ready: false });
  const dialogRef = useRef<HTMLDialogElement>(null);
  const modalRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const summaryId = useId();
  const dialogId = useId();
  const hasError = !!frameState.error;

  const handleState = useCallback((state: FrameState) => {
    setFrameState(state);
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (expanded) {
      // Close the non-modal dialog first. Keep the iframe mounted across the transition.
      if (!modalRef.current && typeof dialog.showModal === 'function') {
        if (dialog.open) dialog.close();
        dialog.showModal();
        modalRef.current = true;
      }
      return;
    }
    if (modalRef.current) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
      modalRef.current = false;
    }
    // Keep the inline, non-modal dialog in the document after closing the top-layer view.
    if (!dialog.open) dialog.open = true;
    dialog.parentElement?.style.removeProperty('height');
    const returnFocus = returnFocusRef.current;
    returnFocusRef.current = null;
    if (returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
      returnFocus.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  }, [expanded]);

  function reload() {
    setSave('');
    setFrameState({ ready: false });
    setReset((value) => value + 1);
  }

  function toggleExpanded() {
    setSave('');
    if (!expanded) {
      const card = dialogRef.current?.parentElement;
      if (card) card.style.height = card.getBoundingClientRect().height + 'px';
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setExpanded((value) => !value);
  }

  return (
    <section className="pi-living-card" data-widget-id={messageId} data-expanded={expanded}>
      <dialog
        ref={dialogRef}
        id={dialogId}
        className="pi-living-card-dialog"
        data-expanded={expanded}
        aria-labelledby={titleId}
        aria-describedby={spec.summary ? summaryId : undefined}
        open
        onCancel={(event) => {
          if (!expanded) return;
          event.preventDefault();
          setExpanded(false);
        }}
      >
        <header className="pi-living-card-header">
          <div className="pi-living-card-heading">
            <h3 id={titleId}>{spec.title}</h3>
            {spec.summary && <p id={summaryId}>{spec.summary}</p>}
          </div>
          <LivingToolbar
            expanded={expanded}
            dialogId={dialogId}
            hasError={hasError}
            ready={frameState.ready}
            hasSVG={!!frameState.hasSVG}
            canDraft={!!onDraft}
            busy={busy}
            onReset={reload}
            onExpand={toggleExpanded}
            onFollow={() => act('follow')}
            onEdit={() => act('edit')}
            onExport={act}
          />
        </header>
        {save && (
          <span className="pi-living-card-status" role={error ? 'alert' : 'status'}>
            {save}
          </span>
        )}
        <div className="pi-living-card-stage" aria-busy={!frameState.ready && !hasError} hidden={hasError}>
          <WidgetFrame
            capture={capture}
            spec={spec}
            storageKey={storageKey}
            expanded={expanded}
            reset={reset}
            onState={handleState}
            onEscape={() => setExpanded(false)}
          />
        </div>
        {!hasError && review && <WidgetReview review={review} />}
        {hasError && (
          <div className="pi-living-card-error" role="alert">
            <p>交互内容暂时无法载入，请重新加载。</p>
            <button type="button" data-living-reload onClick={reload}>
              重新加载
            </button>
            {onDraft && (
              <button
                type="button"
                onClick={() =>
                  onDraft('请修复「' + spec.title + '」这张交互卡片的渲染问题，重新生成完整可操作的演示。')
                }
              >
                请 AI 修复
              </button>
            )}
          </div>
        )}
      </dialog>
    </section>
  );
}
