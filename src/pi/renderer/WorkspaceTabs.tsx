import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Session, View } from '../shared';
import { homeId, workspaceViews, tabTitle, workTab, type Deck, type WorkspaceTab } from './workspace-tabs';
import { recentWorkTabs } from './work-recent-tabs';
import './work-recent-tabs.css';
import { Icon } from '../../renderer/Icons';
import { changeTurns } from './workbench-diff-model';
export function WorkspaceTabs({
  compact,
  owner,
  deck,
  active,
  sessions,
  views,
  visit,
  close,
  move,
  pin,
}: {
  compact?: boolean;
  owner: string;
  deck: Deck;
  active: string;
  sessions: Session[];
  views: Record<string, View>;
  visit: (t: WorkspaceTab) => void;
  close: (id: string) => void;
  move: (id: string, to: string) => void;
  pin: (id: string) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState('');
  const [list, setList] = useState<'recent' | 'all' | 'manage'>('recent');
  useEffect(() => {
    if (!compact) return;
    const menu = bar.current?.closest('.work-popup');
    const reset = () => { if (!menu?.matches(':popover-open')) setList('recent'); };
    menu?.addEventListener('toggle', reset);
    return () => menu?.removeEventListener('toggle', reset);
  }, [compact]);
  const dragged = useRef('');
  const fileMenu = useRef<HTMLDivElement>(null);
  const fileTrigger = useRef<HTMLButtonElement | null>(null);
  const [menuId, setMenuId] = useState('');
  const menuTab = deck.tabs.find((tab) => tab.id === menuId);
  function openFileMenu(id: string, x: number, y: number, trigger: HTMLButtonElement | null) {
    const element = fileMenu.current;
    if (!element) return;
    setMenuId(id);
    fileTrigger.current = trigger;
    element.style.left = Math.max(8, Math.min(x, window.innerWidth - 186)) + 'px';
    element.style.top = Math.max(8, Math.min(y, window.innerHeight - 58)) + 'px';
    element.showPopover();
    element.querySelector('button')?.focus();
  }
  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      const element = fileMenu.current;
      if (
        element?.matches(':popover-open') &&
        event.target instanceof Node &&
        !element.contains(event.target)
      )
        element.hidePopover();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && fileMenu.current?.matches(':popover-open')) {
        event.preventDefault();
        fileMenu.current.hidePopover();
        fileTrigger.current?.focus();
      }
    }
    window.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('keydown', escape);
    };
  }, []);
  useLayoutEffect(() => {
    if (compact && list === 'manage' && document.activeElement === document.body)
      bar.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const el = bar.current?.querySelector('[aria-current="page"]');
    el?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, deck.tabs, list, compact]);
  if (!deck.tabs.length) return null;
  function nameOfTab(tab: WorkspaceTab) {
    if (tab.selection?.tab === 'plan') {
      const view = views[tab.sessionId];
      const plans = [...(view?.messages ?? []), ...(view?.pending ?? [])]
        .flatMap(item => item.planDocument ?? []);
      const index = plans.findIndex(doc => doc.id === tab.selection?.messageId);
      if (index >= 0) return '计划 ' + (index + 1) + ' · ' + plans[index].title;
    }
    const turn =
      tab.selection?.turnId &&
      changeTurns(views[tab.sessionId]?.messages ?? []).find((turn) => turn.id === tab.selection?.turnId);
    return tabTitle(tab, sessions.find((s) => s.id === tab.sessionId)?.title, turn ? turn.number : undefined);
  }
  const recent = compact && list === 'recent';
  const tabs = recent ? recentWorkTabs(deck, nameOfTab) : [workTab(owner), ...deck.tabs];
  return (
    <div className="friend-tabs-head" data-wr-list={compact ? list : undefined}>
      {compact && <div className="wr-tabs-heading">
        <strong>{recent ? '最近的标签' : list === 'all' ? '全部标签' : '管理标签'}</strong>
        <button data-keep-open onClick={() => setList(recent ? 'all' : 'recent')}>
          {recent ? '查看全部' : '返回最近'}
        </button>
      </div>}
      {recent && !tabs.length && <span className="wr-tab-empty">暂无其他标签</span>}
      <nav aria-label="已打开的工作台标签" className="friend-tabs" ref={bar}>
        {tabs.map((t) => {
          const name = nameOfTab(t);
          const full = t.selection?.path || t.selection?.url || t.selection?.previewPath || name;
          const revision = t.selection?.messageId;
          const files =
            views[t.sessionId]?.messages.filter((m) => m.applied && m.file === t.selection?.path) ?? [];
          const version = files.findIndex((m) => m.id === revision);
          const tag = revision ? (version >= 0 ? 'v' + (version + 1) : '快照') : '当前';
          const location = t.selection?.path
            ? [sessions.find((s) => s.id === t.sessionId)?.title, full, tag].filter(Boolean).join(' · ')
            : t.selection?.turnId
              ? [sessions.find((s) => s.id === t.sessionId)?.title, full].filter(Boolean).join(' · ')
              : full;
          const duplicate = deck.tabs.filter((x) => nameOfTab(x) === name).length > 1;
          return (
            <div
              key={t.id}
              draggable={!recent && t.id !== homeId}
              onDragStart={(e) => {
                dragged.current = t.id;
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (dragged.current && t.id !== homeId) {
                  e.preventDefault();
                  setHover(t.id);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragged.current) move(dragged.current, t.id);
                dragged.current = '';
                setHover('');
              }}
              onDragEnd={() => {
                dragged.current = '';
                setHover('');
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && t.id !== homeId) close(t.id);
              }}
              onContextMenu={(event) => {
                if (!t.selection?.path) return;
                event.preventDefault();
                openFileMenu(t.id, event.clientX, event.clientY, event.currentTarget.querySelector('button'));
              }}
              data-pinned={t.pinned || undefined}
              data-drop={hover === t.id || undefined}
              data-kind={t.id === homeId ? 'home' : t.selection?.path ? 'document' : t.type}
              className={active === t.id ? 'chosen' : ''}
            >
              <button
                aria-label={'切换到' + name + (duplicate ? ' · ' + location : '')}
                aria-current={active === t.id ? 'page' : undefined}
                title={t.id === homeId ? '返回概览' : location + (t.pinned ? ' · 已固定' : '')}
                onClick={() => visit(t)}
                onKeyDown={(event) => {
                  if (
                    !t.selection?.path ||
                    !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
                  )
                    return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openFileMenu(t.id, rect.left, rect.bottom, event.currentTarget);
                }}
              >
                <Icon
                  size={14}
                  name={
                    t.id === homeId
                      ? 'workbench'
                      : t.type !== 'work'
                        ? t.type === 'child'
                          ? 'agent'
                          : 'chat'
                        : t.selection?.path
                          ? 'file'
                          : t.selection?.tab === 'browser'
                            ? 'globe'
                            : (workspaceViews.find(([tab]) => tab === t.selection?.tab)?.[2] ?? 'history')
                  }
                />
                <span>{compact && duplicate && (t.selection?.path || t.selection?.previewPath) ? full : name}</span>
                {t.pinned && (
                  <span className="friend-pin-mark" aria-label="已固定" title="已固定">
                    <Icon name="pin" size={12} />
                  </span>
                )}
                {t.selection?.path && duplicate && <small>{tag}</small>}
              </button>
              {compact && list === 'manage' && t.selection?.path && (
                <button type="button" data-keep-open aria-label={(t.pinned ? '取消固定 ' : '固定 ') + name}
                  aria-pressed={!!t.pinned} onClick={() => pin(t.id)}>
                  <Icon name="pin" size={14} />
                </button>
              )}
              {t.id !== homeId && (!compact || list === 'manage') && (
                <button
                  data-tab-close
                  aria-label={'关闭标签 ' + name}
                  title={'关闭 ' + location}
                  onClick={() => close(t.id)}
                >
                  ×
                </button>
              )}
            </div>
          );
        })}
      </nav>
      {compact && list !== 'manage' && <button className="wr-manage-tabs" data-keep-open onClick={() => setList('manage')}>
        管理标签 <Icon name="forward" size={15} />
      </button>}
      {compact && list === 'manage' && <small className="wr-tab-empty">拖动标签可排序，可固定文件或关闭标签。</small>}
      <div ref={fileMenu} popover="manual" id="friend-file-tab-menu" role="menu" aria-label="文件标签操作">
        <button
          role="menuitem"
          onClick={() => {
            if (menuTab) pin(menuTab.id);
            fileMenu.current?.hidePopover();
            fileTrigger.current?.focus();
          }}
        >
          <Icon name="pin" size={15} /> {menuTab?.pinned ? '取消固定' : '固定标签'}
        </button>
      </div>
      {!compact && <>
      <button
        aria-label="添加标签页"
        title="添加标签页"
        className="pi-icon-button friend-add"
        popoverTarget="friend-tab-picker"
        aria-haspopup="menu"
      >
        <Icon name="plus" size={18} />
      </button>
      <div
        popover="auto"
        id="friend-tab-picker"
        ref={menu}
        role="menu"
        aria-label="添加标签页"
        onToggle={(event) => {
          if (event.currentTarget.matches(':popover-open'))
            event.currentTarget.querySelector<HTMLButtonElement>('button')?.focus();
        }}
        onKeyDown={(event) => {
          const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const pos = buttons.indexOf(document.activeElement as HTMLButtonElement);
            buttons[(pos + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
          }
        }}
      >
        {workspaceViews.map(([tab, label, icon, key]) => (
          <button
            key={tab}
            role="menuitem"
            aria-label={label}
            onClick={() => {
              menu.current?.hidePopover();
              visit(workTab(owner, { tab }));
            }}
          >
            <Icon name={icon} size={16} />
            {label}
            {key && <kbd>{key}</kbd>}
          </button>
        ))}
      </div>
      </>}
    </div>
  );
}
