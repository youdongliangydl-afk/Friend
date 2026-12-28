import { useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { draftToken } from './draft-buffer';
import { Icon } from '../../renderer/Icons';
import type { CaptureRegion } from '../capture-cache';
import { nameOf } from './Conversation';
import { captureArea, type CaptureSource } from './composer-capture';
import './capture.css';
import './composer-capture.css';

export function isPicture(path: string) {
  return /[.](png|jpe?g|gif|webp)$/i.test(path);
}

export function DraftChip({ id, path, onRemove, source, retake, onReturn }: {
  id: string;
  path: string;
  onRemove: () => void;
  source?: CaptureSource;
  retake?: () => void;
  onReturn?: () => void;
}) {
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const name = nameOf(path);
  useEffect(() => {
    if (draftToken(path) || !isPicture(path)) return;
    let active = true;
    void window.friendPi.attachmentImage(id, path).then(
      (value) => {
        if (active) setImage(value);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [id, path]);
  const caption = source === 'app' ? '窗口截图' : source === 'system' ? '系统截图' : undefined;
  const label = caption ?? name.replace(/^(截图|粘贴图片)-\d{4}-.*/, '$1');
  const preview = () => dialog.current?.showModal();
  const retry = () => {
    if (dialog.current?.open) dialog.current.close();
    retake?.();
  };
  return (
    <span className={'pi-draft-chip' + (image ? ' with-image' : '')} title={draftToken(path) ? name + ' · 发送时的快照' : path}>
      {image ? (
        <button
          type="button"
          className="pi-draft-thumb"
          aria-label={'预览 ' + name}
          onClick={preview}
        >
          <img src={image} alt={label} />
        </button>
      ) : (
        <Icon name="file" size={16} />
      )}
      <span>
        {label}
        {failed && <small>无法预览</small>}
      </span>
      {source && image && <button type="button" className="pi-capture-link" onClick={preview}>预览</button>}
      {source && <button type="button" className="pi-capture-link" onClick={retry} disabled={!retake}>重新截取</button>}
      <button type="button" className="pi-chip-close" aria-label={'移除 ' + name} onClick={onRemove}>
        ×
      </button>
      {image && (
        <dialog
          ref={dialog}
          className="pi-material-dialog pi-draft-dialog"
          aria-label="待发送图片"
          onClose={onReturn}
          onClick={(e) => {
            if (e.target === dialog.current) dialog.current.close();
          }}
        >
          <header>
            <strong>{caption ? '待发送 · ' + caption : name}</strong>
            <button type="button" onClick={() => dialog.current?.close()} aria-label="关闭图片预览">
              ×
            </button>
          </header>
          <img src={image} alt={name} />
          {source && (
            <footer>
              <small>{source === 'app' ? '仅截取 Friend 窗口内选定的内容' : '已截取系统选区'}</small>
              <button type="button" disabled={!retake} onClick={retry}>重新截取</button>
              <button type="button" onClick={() => dialog.current?.close()}>返回草稿</button>
            </footer>
          )}
        </dialog>
      )}
    </span>
  );
}
type Point = { x: number; y: number };
const point = (e: PointerEvent) => ({
  x: Math.min(innerWidth, Math.max(0, Math.round(e.clientX))),
  y: Math.min(innerHeight, Math.max(0, Math.round(e.clientY))),
});
export function CaptureSelection({ onFinish }: {
  onFinish: (region?: CaptureRegion | 'too-small') => void;
}) {
  const start = useRef<Point | undefined>(undefined);
  const [rect, setRect] = useState<CaptureRegion>();
  const dialog = useRef<HTMLDialogElement>(null);
  function finish(region?: CaptureRegion | 'too-small') {
    if (!dialog.current?.open) return;
    start.current = undefined;
    // Close synchronously, even if React batches the unmount with the next render.
    dialog.current.close();
    onFinish(region);
  }
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const cancel = () => finish();
    window.addEventListener('resize', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('resize', cancel);
      window.removeEventListener('blur', cancel);
      element.close();
    };
  }, []);
  return createPortal(
    <dialog
      ref={dialog}
      className="pi-region"
      aria-label="框选截图区域"
      onCancel={(e) => {
        e.preventDefault();
        finish();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        finish();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || (e.target as HTMLElement).closest('button')) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = point(e);
        setRect(undefined);
      }}
      onPointerMove={(e) => {
        if (start.current && e.isPrimary) setRect(captureArea(start.current, point(e)));
      }}
      onPointerCancel={() => finish()}
      onLostPointerCapture={() => { if (start.current) finish(); }}
      onPointerUp={(e) => {
        if (!start.current || e.button !== 0 || !e.isPrimary) return;
        const region = captureArea(start.current, point(e));
        start.current = undefined;
        if (region.width < 4 || region.height < 4) {
          finish('too-small');
          return;
        }
        finish(region);
      }}
    >
      {rect && rect.width > 0 && rect.height > 0 ? (
        <div
          className="pi-region-selection"
          style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
        >
          <b>
            {rect.width} × {rect.height}
          </b>
        </div>
      ) : (
        <div className="pi-region-hint">
          拖动选取 Friend 窗口区域{' '}
          <button type="button" onClick={() => finish()}>
            取消 <kbd>Esc</kbd>
          </button>
        </div>
      )}
    </dialog>,
    document.body,
  );
}
export function CaptureButton({
  onCapture,
  disabled,
  onOpen,
}: {
  onOpen: () => void;
  onCapture: (source: CaptureSource) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  function choose(mode: 'app' | 'system') {
    menu.current?.hidePopover();
    onCapture(mode);
  }
  return (
    <div className="pi-picker-anchor pi-capture">
      <button
        ref={button}
        type="button"
        aria-label="截图"
        className="pi-icon-button"
        title="截图"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          onOpen();
          const target = menu.current!,
            rect = button.current!.getBoundingClientRect();
          target.style.left = Math.max(8, Math.min(innerWidth - 214, rect.left - 4)) + 'px';
          target.style.bottom = Math.max(8, innerHeight - rect.top + 6) + 'px';
          target.togglePopover();
        }}
      >
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 7h4l2-3h6l2 3h4v13H3z" strokeLinejoin="round" />
          <circle cx="12" cy="13" r="3.5" />
        </svg>
      </button>
      <div popover="auto" ref={menu} className="pi-capture-menu" role="menu" aria-label="选择截图范围"
        id={menuId} onToggle={event => setOpen(event.currentTarget.matches(':popover-open'))}>
        <button type="button" role="menuitem" onClick={() => choose('app')}>
          <Icon name="workbench" size={16} />
          截取窗口区域
        </button>
        <button type="button" role="menuitem" onClick={() => choose('system')}>
          <Icon name="appearance" size={16} />
          系统区域截图
        </button>
      </div>
    </div>
  );
}
