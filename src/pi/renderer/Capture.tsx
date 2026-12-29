import { useEffect, useRef, useState } from 'react';
import { draftToken } from './draft-buffer';
import { Icon } from '../../renderer/Icons';
import { nameOf } from './Conversation';
import { type CaptureSource } from './composer-capture';
import './capture.css';

export function isPicture(path: string) {
  return /[.](png|jpe?g|gif|webp)$/i.test(path);
}

export function DraftChip({ id, path, onRemove, source, onReturn }: {
  id: string;
  path: string;
  onRemove: () => void;
  source?: CaptureSource;
  onReturn?: () => void;
}) {
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const name = nameOf(path);
  useEffect(() => {
    if (!isPicture(path)) return;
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
      <button type="button" className="pi-chip-close" aria-label={'移除 ' + name} onClick={onRemove}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M3 3l6 6m0-6L3 9" />
        </svg>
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
        </dialog>
      )}
    </span>
  );
}
