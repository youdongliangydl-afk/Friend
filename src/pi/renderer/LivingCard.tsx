import { useCallback, useLayoutEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { WidgetReview } from './WidgetReview';
import type { WidgetSpec, WidgetReviewResult } from '../widget';
import { WidgetFrame, savedControls } from './WidgetFrame';
import './living-card.css';

interface FrameState {
  error?: string;
  selection?: string;
  ready: boolean;
}

export function LivingCard({
  spec,
  review,
  sessionId,
  messageId,
  onDraft,
}: {
  spec: WidgetSpec;
  review?: WidgetReviewResult;
  sessionId: string;
  messageId: string;
  onDraft?: (text: string) => void;
}) {
  const storageKey = sessionId + ':' + messageId;
  const [save, setSave] = useState('');
  useLayoutEffect(() => {
    if (!save || save === '正在保存') return;
    const timer = window.setTimeout(() => setSave(''), 1900);
    return () => window.clearTimeout(timer);
  }, [save]);
  async function download() {
    setSave('正在保存');
    try {
      const { canceled } = await window.friendPi.exportWidget(
        sessionId,
        messageId,
        savedControls(storageKey, false),
      );
      setSave(canceled ? '' : '已保存');
    } catch {
      setSave('保存失败');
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

  const handleState = useCallback((state: { error?: string; selection?: string; ready: boolean }) => {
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
    if (!expanded) {
      const card = dialogRef.current?.parentElement;
      if (card) card.style.height = card.getBoundingClientRect().height + 'px';
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setExpanded((value) => !value);
  }

  function followUp() {
    if (!onDraft || !frameState.ready || hasError) return;
    if (expanded) setExpanded(false);
    const selection = frameState.selection?.trim();
    onDraft(`请基于「${spec.title}」的当前参数继续分析。${selection ? `\n当前选项：${selection}` : ''}`);
  }

  return (
    <section className="pi-living-card" data-expanded={expanded}>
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
          <div className="pi-living-card-controls">
            <button
              type="button"
              aria-label="保存交互网页"
              title="保存为独立 HTML，可在浏览器中打开"
              onClick={download}
              disabled={!frameState.ready || hasError || save === '正在保存'}
            >
              <Icon name="file" size={14} /> {save || '保存'}
            </button>
            <button type="button" data-living-reset disabled={!frameState.ready && !hasError} onClick={reload}>
              <Icon name="history" size={14} /> 重置
            </button>
            <button
              type="button"
              data-living-expand
              aria-label={expanded ? '缩回交互视图' : '放大交互视图'}
              title={expanded ? '缩回交互视图' : '放大交互视图'}
              aria-controls={dialogId}
              aria-expanded={expanded}
              onClick={toggleExpanded}
            >
              <Icon name="workbench" size={14} /> {expanded ? '缩回' : '放大'}
            </button>
            {onDraft && (
              <button
                type="button"
                className="pi-living-card-draft"
                data-living-draft
                disabled={!frameState.ready || hasError}
                onClick={followUp}
              >
                <Icon name="compose" size={14} /> 按当前参数追问
              </button>
            )}
          </div>
        </header>
        <div className="pi-living-card-stage" aria-busy={!frameState.ready && !hasError} hidden={hasError}>
          <WidgetFrame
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
