import { useLayoutEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import { codePath, codeSlice, type CodeReference } from './code-references';
import { fileViewport } from './reveal-search';
import './code-references.css';

export type CodeSource = {
  owner: string;
  workspace: string;
  revision: string;
  add: (item: CodeReference) => void;
};

function selectedRange(pre: HTMLElement) {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (pre.contains(range.startContainer) && pre.contains(range.endContainer)) return range;
}

function position(pre: HTMLElement, range: Range) {
  const box = pre.getBoundingClientRect();
  const viewport = fileViewport(pre);
  const pane = viewport.getBoundingClientRect();
  const toolbar = viewport.querySelector('.file-reading-tools')?.getBoundingClientRect();
  const left = Math.max(0, box.left, pane.left), right = Math.min(innerWidth, box.right, pane.right);
  const top = Math.max(0, pane.top, toolbar?.bottom ?? 0), bottom = Math.min(innerHeight, pane.bottom);
  const visible = [...range.getClientRects()].filter(rect => rect.width && rect.height &&
    rect.top < Math.min(bottom, box.bottom) && rect.bottom > Math.max(top, box.top) &&
    rect.right > left && rect.left < right);
  const last = visible.at(-1);
  if (!last) return;
  // When the selection reaches the end of the file, the panel can still
  // have room below it. If it doesn't, go above the entire visible block.
  const below = last.bottom + 46 <= bottom;
  const above = visible[0].top - 44;
  const y = below ? last.bottom + 6 : Math.max(top + 4, above);
  return {
    left: Math.max(4, Math.min(right - 136, Math.max(left + 4, last.right + 8))),
    top: Math.max(4, Math.min(innerHeight - 42, y)),
  };
}

export function CodeSelection({ source, raw, path, text, error }: {
  source: CodeSource;
  raw: RefObject<HTMLPreElement | null>;
  path: string;
  text: string;
  error: (value: string) => void;
}) {
  const [point, setPoint] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const pre = raw.current;
    if (!pre || !source.revision || !codePath(path)) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const range = selectedRange(pre);
        setPoint(range && range.toString().trim() ? position(pre, range) : undefined);
      });
    };
    update();
    document.addEventListener('selectionchange', update);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [raw, path, text, source.revision]);
  function insert() {
    const pre = raw.current;
    if (!pre || !pre.isConnected) return;
    const range = selectedRange(pre);
    if (!range) return;
    // DOM Range.toString uses text nodes, unlike Selection.toString which
    // can synthesize line breaks between block-level syntax spans.
    const prefix = document.createRange();
    prefix.selectNodeContents(pre);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    const selected = range.toString();
    const part = codeSlice(text, start, start + selected.length);
    if (!part || part.text !== selected || pre.textContent !== text) return;
    try {
      source.add({ ...part, id: crypto.randomUUID(), owner: source.owner, workspace: source.workspace,
        path, revision: source.revision });
      document.getSelection()?.removeAllRanges();
      setPoint(undefined);
    } catch (e) {
      error(e instanceof Error ? e.message : '请重新选择代码。');
    }
  }
  if (!point) return null;
  return createPortal(
    <button className="pi-quote-source" type="button" style={point}
      onMouseDown={event => event.preventDefault()} onClick={insert}>
      <Icon name="reply" size={16} />引用到会话
    </button>,
    raw.current?.closest('.pi-app') ?? document.body,
  );
}
