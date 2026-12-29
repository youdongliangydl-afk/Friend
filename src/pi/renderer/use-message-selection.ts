import { useEffect, useState, type RefObject } from 'react';

function insideText(body: HTMLElement, node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement;
  return !!element && body.contains(element) && !!element.closest('.pi-user-text, .markdown') &&
    !element.closest('nav, button, input, select, textarea, figcaption, [contenteditable]');
}

export function messageSelection(body: HTMLElement | null) {
  const selection = document.getSelection();
  if (!body || !selection || selection.isCollapsed || selection.rangeCount !== 1 ||
      !insideText(body, selection.anchorNode) || !insideText(body, selection.focusNode)) return;
  const text = selection.toString();
  if (!text.trim()) return;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const y = rect.top >= 56 ? rect.top - 48 : rect.bottom + 5;
  return { text, x: rect.left + rect.width / 2, y: Math.max(5, Math.min(y, innerHeight - 50)) };
}

// A selection is ephemeral, scoped to one rendered message and never restored
// across a draft switch. Register outside listeners only while a menu is visible.
export function useMessageSelection(body: RefObject<HTMLElement | null>, text: string) {
  const [selection, setSelection] = useState<ReturnType<typeof messageSelection>>();
  const close = () => setSelection(undefined);
  useEffect(close, [text]);
  useEffect(() => {
    if (!selection) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      document.getSelection()?.removeAllRanges();
      close();
    };
    const outside = (event: Event) => {
      if (!(event.target instanceof Element && event.target.closest('.pi-selection-actions'))) close();
    };
    const changed = () => {
      if (document.activeElement?.closest('.pi-selection-actions')) return;
      if (messageSelection(body.current)?.text !== selection.text) close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('selectionchange', changed);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('selectionchange', changed);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [selection, body]);
  return { selection, close, read: () => setSelection(messageSelection(body.current)) };
}
