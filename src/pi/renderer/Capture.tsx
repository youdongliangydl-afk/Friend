import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { draftToken } from './draft-buffer';
import { Icon } from '../../renderer/Icons';
import type { CaptureRegion } from '../capture-cache';
import { nameOf } from './Conversation';
import './capture.css';

export function isPicture(path: string) {
  return /[.](png|jpe?g|gif|webp)$/i.test(path);
}

export function DraftChip({ id, path, onRemove }: { id: string; path: string; onRemove: () => void }) {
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
  const label = name.replace(/^(截图|粘贴图片)-\d{4}-.*/, '$1');
  return (
    <span className={'pi-draft-chip' + (image ? ' with-image' : '')} title={draftToken(path) ? name + ' · 发送时的快照' : path}>
      {image ? (
        <button
          type="button"
          className="pi-draft-thumb"
          aria-label={'预览 ' + name}
          onClick={() => dialog.current?.showModal()}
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
      <button type="button" className="pi-chip-close" aria-label={'移除 ' + name} onClick={onRemove}>
        ×
      </button>
      {image && (
        <dialog
          ref={dialog}
          className="pi-material-dialog pi-draft-dialog"
          aria-label="待发送图片"
          onClick={(e) => {
            if (e.target === dialog.current) dialog.current.close();
          }}
        >
          <header>
            <strong>{name}</strong>
            <button type="button" onClick={() => dialog.current?.close()} aria-label="关闭图片预览">
              ×
            </button>
          </header>
          <img src={image} alt={name} />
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
function area(a: Point, b: Point): CaptureRegion {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}
function Selection({ finish }: { finish: (region?: CaptureRegion) => void }) {
  const start = useRef<Point | undefined>(undefined);
  const [rect, setRect] = useState<CaptureRegion>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const cancel = () => finish();
    window.addEventListener('resize', cancel);
    return () => {
      window.removeEventListener('resize', cancel);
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
        setRect(area(start.current, start.current));
      }}
      onPointerMove={(e) => {
        if (start.current && e.isPrimary) setRect(area(start.current, point(e)));
      }}
      onPointerCancel={() => finish()}
      onPointerUp={(e) => {
        if (!start.current || e.button !== 0 || !e.isPrimary) return;
        const region = area(start.current, point(e));
        start.current = undefined;
        if (region.width < 4 || region.height < 4) {
          setRect(undefined);
          return;
        }
        finish(region);
      }}
    >
      {rect ? (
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
}: {
  onCapture: (region: CaptureRegion | 'system') => void;
  disabled: boolean;
}) {
  const [selecting, setSelecting] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  function choose(mode: 'app' | 'system') {
    menu.current?.hidePopover();
    if (mode === 'system') onCapture(mode);
    else setSelecting(true);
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
        onClick={() => {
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
          <path d="M6 3v12a3 3 0 0 0 3 3h12M3 6h12a3 3 0 0 1 3 3v12" />
        </svg>
      </button>
      <div popover="auto" ref={menu} className="pi-capture-menu" role="menu" aria-label="选择截图范围">
        <button type="button" role="menuitem" onClick={() => choose('app')}>
          <Icon name="workbench" size={16} />
          截取窗口区域
        </button>
        <button type="button" role="menuitem" onClick={() => choose('system')}>
          <Icon name="appearance" size={16} />
          系统区域截图
        </button>
      </div>
      {selecting && (
        <Selection
          finish={(rect) => {
            setSelecting(false);
            if (rect) onCapture(rect);
          }}
        />
      )}
    </div>
  );
}
