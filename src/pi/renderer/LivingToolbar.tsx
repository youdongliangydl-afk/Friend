import { useRef, useId } from 'react';
import { Icon } from '../../renderer/Icons';
import './living-toolbar.css';

type ExportKind = 'copy' | 'png' | 'svg' | 'html';

export function LivingToolbar(props: {
  expanded: boolean;
  ready: boolean;
  busy: boolean;
  hasSVG: boolean;
  hasError: boolean;
  canDraft: boolean;
  dialogId: string;
  onReset: () => void;
  onExpand: () => void;
  onFollow: () => void;
  onEdit: () => void;
  onExport: (kind: ExportKind) => void;
}) {
  const {
    expanded,
    ready,
    busy,
    hasSVG,
    hasError,
    canDraft,
    dialogId,
    onReset,
    onExpand,
    onFollow,
    onEdit,
    onExport,
  } = props;
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const exportDisabled = busy || !ready || hasError;
  const save = (kind: ExportKind) => {
    menu.current?.hidePopover();
    onExport(kind);
  };
  return (
    <div className="pi-living-card-controls pi-living-toolbar" data-expanded={expanded}>
      <button
        type="button"
        className="pi-living-tool"
        data-living-reset
        aria-label="重置"
        title="重置"
        disabled={(!ready && !hasError) || busy}
        onClick={onReset}
      >
        <Icon name="history" size={15} />
        <span className="pi-living-tool-label">重置</span>
      </button>
      <button
        type="button"
        className="pi-living-tool"
        data-living-expand
        aria-label={expanded ? '缩回交互视图' : '放大交互视图'}
        title={expanded ? '缩回交互视图' : '放大交互视图'}
        aria-controls={dialogId}
        aria-expanded={expanded}
        disabled={busy}
        onClick={onExpand}
      >
        <Icon name="workbench" size={15} />
        <span className="pi-living-tool-label">{expanded ? '缩回' : '放大'}</span>
      </button>
      <span className="pi-living-toolbar-divider" aria-hidden="true" />
      <button
        type="button"
        className="pi-living-tool pi-living-card-draft"
        data-living-draft
        aria-label="按当前参数追问"
        title="按当前参数追问"
        disabled={!canDraft || !ready || hasError || busy}
        onClick={onFollow}
      >
        <Icon name="reply" size={15} />
        <span className="pi-living-tool-label">追问</span>
      </button>
      <button
        type="button"
        className="pi-living-tool pi-living-tool-icon"
        aria-label="复制图片"
        title="复制整张画面为图片"
        disabled={exportDisabled}
        onClick={() => onExport('copy')}
      >
        <Icon name="copy" size={15} />
      </button>
      <button
        type="button"
        className="pi-living-tool pi-living-tool-icon"
        aria-label="继续编辑"
        title="继续编辑"
        disabled={!canDraft || exportDisabled}
        onClick={onEdit}
      >
        <Icon name="compose" size={15} />
        <span className="pi-living-tool-label">继续编辑</span>
      </button>
      <button
        type="button"
        className="pi-living-tool pi-living-export"
        aria-label="导出"
        title="导出"
        popoverTarget={menuId}
        disabled={exportDisabled}
      >
        <Icon name="file" size={15} />
        <span className="pi-living-tool-label">导出</span>
        <span className="pi-living-export-arrow" aria-hidden="true" />
      </button>
      <div
        popover="auto"
        id={menuId}
        ref={menu}
        className="pi-living-export-menu"
        aria-label="导出格式"
        onToggle={(e) => {
          if (e.currentTarget.matches(':popover-open'))
            e.currentTarget.querySelector('button')?.focus({ preventScroll: true });
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
          const i = items.indexOf(document.activeElement as HTMLButtonElement);
          items[(i + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
        }}
      >
        <button type="button" aria-label="导出 PNG" onClick={() => save('png')}>
          <Icon name="copy" size={15} />
          完整画面 <kbd>PNG</kbd>
        </button>
        <button type="button" aria-label="导出 SVG" disabled={!hasSVG} onClick={() => save('svg')}>
          <Icon name="source" size={15} />
          {hasSVG ? '矢量图形' : '无矢量图形'} <kbd>SVG</kbd>
        </button>
        <button type="button" aria-label="保存交互网页" onClick={() => save('html')}>
          <Icon name="file" size={15} />
          交互网页 <kbd>HTML</kbd>
        </button>
      </div>
    </div>
  );
}
