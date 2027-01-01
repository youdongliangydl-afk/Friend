import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { GitIcon } from './GitIcon';
import { moveTab, orderedTabs, readTabOrder, saveTabOrder, startTabDrag } from './work-tab-order';
import { WorkMenu } from './WorkMenu';
import './work-tab-manager.css';
const contentKinds = {
  browser: ['globe', '网页'],
  terminal: ['terminal', '终端'],
  files: ['folder', '文件'],
  repository: ['source', 'Git'],
  side: ['chat', '侧边对话'],
} as const;

export interface WorkContentTab {
  id: string;
  kind: keyof typeof contentKinds;
  title?: string;
  path?: string;
  selected: boolean;
  onSelect: () => void;
  onClose?: () => void;
}

// The strip is the offset parent. Move only its horizontal viewport, never
// the transcript, workbench content or an ancestor of the window controls.
export function revealWorkTab(strip: HTMLElement, tab: HTMLElement) {
  if (!strip.clientWidth) return;
  const left = tab.offsetLeft - 4;
  const right = tab.offsetLeft + tab.offsetWidth + 4;
  if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left);
  else if (right > strip.scrollLeft + strip.clientWidth)
    strip.scrollLeft = Math.min(strip.scrollWidth, right) - strip.clientWidth;
}

export function watchWorkTabs(strip: HTMLElement) {
  const wheel = (event: WheelEvent) => {
    // Native sideways gestures include inertia, trackpad diagonals and
    // horizontal wheels. Only translate a strictly vertical wheel.
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.deltaX || !event.deltaY) return;
    const max = strip.scrollWidth - strip.clientWidth;
    if (max <= 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
    const next = Math.min(max, Math.max(0, strip.scrollLeft + event.deltaY * unit));
    if (next === strip.scrollLeft) return;
    event.preventDefault();
    strip.scrollLeft = next;
  };
  const reveal = () => {
    const tab = strip.querySelector<HTMLElement>('[data-work-tab][data-current]');
    if (tab) revealWorkTab(strip, tab);
  };
  strip.addEventListener('wheel', wheel, { passive: false });
  const observer = new ResizeObserver(reveal);
  observer.observe(strip);
  reveal();
  return () => {
    observer.disconnect();
    strip.removeEventListener('wheel', wheel);
  };
}

function ContentTabs({ items: source, sessionId, browse }: {
  items: WorkContentTab[];
  sessionId?: string;
  browse?: () => void;
}) {
  const [query, filter] = useState('');
  const [order, setOrder] = useState(() => readTabOrder(sessionId));
  const items = orderedTabs(source, order);
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  const blockClick = useRef(false);
  const moved = useRef<HTMLButtonElement | null>(null);
  function reorder(from: number, to: number, button: HTMLButtonElement) {
    const next = moveTab(items, order, from, to);
    if (next === order) return;
    moved.current = button;
    setOrder(next);
    saveTabOrder(sessionId, next);
  }
  const strip = useRef<HTMLElement>(null);
  // Fresh callback identities on every streaming update must not pull the
  // reader back to the selected tab while they scroll through the others.
  const layout = JSON.stringify(items.map(t => [t.id, t.kind, t.title, t.selected, !!t.onClose]));
  const identities = JSON.stringify(items.map(t => [t.kind, t.id]));
  useLayoutEffect(() => () => {
    cancelDrag.current?.();
    cancelDrag.current = undefined;
  }, [identities]);
  useLayoutEffect(() => {
    const stop = watchWorkTabs(strip.current!);
    const button = moved.current;
    moved.current = null;
    if (button && strip.current!.contains(button)) {
      button.focus({ preventScroll: true });
      revealWorkTab(strip.current!, button.parentElement!);
    }
    return stop;
  }, [layout]);

  return (
    <div className="work-dock work-content-dock">
      <nav
        ref={strip}
        aria-label={browse ? "已打开的文件" : "项目工作台"}
        className="work-content-strip"
        onPointerDownCapture={() => {
          cancelDrag.current?.();
          blockClick.current = false;
        }}
        onClickCapture={e => {
          if (!blockClick.current || !e.detail) return;
          e.preventDefault();
          e.stopPropagation();
          blockClick.current = false;
        }}
        onKeyDown={e => {
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey ||
              e.shiftKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-work-tool]'));
          const from = buttons.findIndex(button => button.parentElement?.contains(e.target as Node));
          if (from < 0) return;
          if (e.altKey) {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            e.stopPropagation();
            cancelDrag.current?.();
            reorder(from, from + (e.key === 'ArrowLeft' ? -1 : 1), buttons[from]);
            return;
          }
          const index = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
            (from + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
          e.preventDefault();
          e.stopPropagation();
          buttons[index].focus({ preventScroll: true });
        }}
      >
        {items.map(item => {
          const [icon, label] = contentKinds[item.kind];
          const title = item.title?.trim();
          const detail = title && title !== label ? title : undefined;
          const name = detail ? label + ' · ' + detail : label;
          return (
            <div
              className="work-content-tab"
              key={item.id}
              data-work-tab={item.id}
              data-current={item.selected || undefined}
              onFocus={e => revealWorkTab(e.currentTarget.parentElement!, e.currentTarget)}
            >
              <button
                type="button"
                data-work-tool={item.kind}
                aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                onPointerDown={e => {
                  const button = e.currentTarget;
                  cancelDrag.current = startTabDrag(strip.current!, button, e.nativeEvent,
                    () => { blockClick.current = true; }, (from, to) => reorder(from, to, button));
                }}
                title={item.path ?? name}
                aria-label={name}
                aria-pressed={item.selected}
                onClick={() => item.onSelect()}
              >
                {item.kind === 'repository' ? <GitIcon /> :
                  <Icon name={browse && item.kind === 'files' ? 'file' : icon} size={15} />}
                {(!browse || !detail) && <span>{label}</span>}
                {detail && <span className="work-tab-title">{!browse && '· '}{detail}</span>}
              </button>
              {item.onClose && (
                <button
                  type="button"
                  data-tab-close
                  title={'关闭 ' + name}
                  aria-label={'关闭标签 ' + name}
                  onClick={() => item.onClose?.()}
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
          );
        })}
      </nav>
      {browse && <>
        {items.length > 2 && <WorkMenu name="全部打开的文件" label={'全部 ' + items.length}>
          <input type="search" placeholder="查找打开的文件" aria-label="查找打开的文件"
            value={query} onChange={e => filter(e.target.value)} />
          {items.filter(t => (t.path || t.title || '').toLowerCase().includes(query.trim().toLowerCase())).map(t =>
            <button key={t.id} aria-pressed={t.selected} onClick={() => { filter(''); t.onSelect(); }}>
              {t.path || t.title || contentKinds[t.kind][1]}
            </button>)}
        </WorkMenu>}
        <button className="pi-icon-button" type="button" onClick={browse} aria-label="浏览项目文件" title="浏览项目文件">
          <Icon name="folder" size={17} />
        </button>
      </>}
    </div>
  );
}

export interface WorkDockControls {
  selected: 'files' | 'repository' | 'terminal' | 'side';
  browse: () => void;
  repository: () => void;
  terminal: () => void;
  side: () => void;
  sidePending: boolean;
}

export function WorkTools({ active, items, children, sessionId, controls }: {
  controls?: WorkDockControls;
  sessionId?: string;
  active: boolean;
  items: WorkContentTab[];
  children: ReactNode;
}) {
  if (!active) return <>{children}</>;
  if (controls) {
    const files = items.filter(t => t.kind === 'browser' || (t.kind === 'files' && !!t.title));
    const sides = items.filter(t => t.kind === 'side');
    const row = controls.selected === 'files' ? files : controls.selected === 'side' && sides.length > 1 ? sides : [];
    return <>
      <nav className="studio-tools" aria-label="工作台工具">
        {(['files', 'repository', 'terminal', 'side'] as const).map(kind =>
          <button key={kind} type="button" data-studio-tool={kind}
            disabled={kind === 'side' && controls.sidePending}
            aria-pressed={controls.selected === kind} onClick={kind === 'files' ? controls.browse : controls[kind]}>
            {contentKinds[kind][1]}
          </button>)}
      </nav>
      {!!row.length && <ContentTabs key={sessionId + ':' + controls.selected} items={row} sessionId={sessionId}
        browse={controls.selected === 'files' ? controls.browse : undefined} />}
    </>;
  }
  return items.length ? <ContentTabs key={sessionId} items={items} sessionId={sessionId} /> : null;
}
