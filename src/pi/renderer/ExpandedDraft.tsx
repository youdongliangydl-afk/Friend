import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

// Promote the existing editor into the top layer. Keeping one textarea preserves
// the IME, selection, undo history, mentions and the session's original draft.
export function useExpandedDraft(field: RefObject<HTMLTextAreaElement | null>, unavailable: boolean) {
  const box = useRef<HTMLElement>(null);
  const [reserved, reserve] = useState(0);
  const expanded = reserved > 0;
  function close() {
    reserve(0);
    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
  }
  useLayoutEffect(() => {
    const panel = box.current;
    if (!expanded || !panel) return;
    if (unavailable) {
      reserve(0);
      return;
    }
    panel.showPopover();
    field.current?.focus({ preventScroll: true });
    function outside(event: Event) {
      if (!panel || event.composedPath().includes(panel) ||
          (event.target instanceof Element && event.target.closest('dialog[open],:popover-open'))) return;
      reserve(0);
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      if (panel.matches(':popover-open')) panel.hidePopover();
    };
  }, [expanded, unavailable, field]);
  return {
    box, expanded, reserved, close,
    open: () => reserve(box.current?.getBoundingClientRect().height ?? 0),
    collapse: () => reserve(0),
  };
}

export function DraftSizeControl({ draft, editor }: {
  draft: string;
  editor: ReturnType<typeof useExpandedDraft>;
}) {
  if (editor.expanded) return <div className="pi-large-heading">
    <strong>编辑草稿</strong>
    <small>Enter 换行　⌘ Enter 发送　·　{Array.from(draft).length.toLocaleString()} 字</small>
    <button type="button" onClick={editor.close} title="收回 · Esc">
      <svg viewBox="0 0 20 20" width="16" height="16" stroke="currentColor" strokeWidth="1.6" fill="none">
        <path d="M11 3v6h6M3 11h6v6M11 9l6-6M9 11l-6 6"/>
      </svg>
      收回
    </button>
  </div>;
  return <button type="button" className="pi-expand-draft" aria-label="展开编辑" title="展开编辑"
    onClick={editor.open}>
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M11 3h6v6M3 11v6h6M17 3l-6 6M3 17l6-6"/>
    </svg>
  </button>;
}
