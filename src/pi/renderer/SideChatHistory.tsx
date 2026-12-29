import { createContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Session, View } from '../shared';
import { sideHistory } from './side-history';
import { SideExcerpt } from './SideExcerpt';
import './side-chat-history.css';

type Props = { onExcerpt?: (draft: string) => boolean; active: boolean; view: View; parent?: View; sessions: Session[]; children: (view: View) => ReactNode };

export const SideChatMessages = createContext(false);

// The main status row can change as usage appears, wraps, or is disabled.
// Measure its border box only. Each conversation keeps its own input height.
export function alignSideFooter(side: HTMLElement) {
  const footer = side.closest('.pi-main-layout')?.querySelector<HTMLElement>(
    ':scope > .pi-ordinary-chat > .pi-compose-wrap > .pi-composer-footer',
  );
  if (!footer) return;
  const clear = () => side.style.removeProperty('--side-footer-height');
  const measure = () => {
    const height = footer.getBoundingClientRect().height;
    if (height > 0) side.style.setProperty('--side-footer-height', height + 'px');
    else clear();
  };
  measure();
  const resize = new ResizeObserver(measure);
  resize.observe(footer, { box: 'border-box' });
  return () => {
    resize.disconnect();
    clear();
  };
}

export function SideChatHistory({ onExcerpt, active, view, parent, sessions, children }: Props) {
  const [open, setOpen] = useState(false);
  const origin = useRef<HTMLDivElement>(null);
  const saved = useRef<number | 'latest'>(0);
  const moved = useRef(false);
  const side = active && view.session.kind === 'chat' && !view.session.isChild;
  const history = useMemo(() => side ? sideHistory(view, sessions, parent) : undefined,
    [side, view, sessions, parent]);
  useLayoutEffect(() => {
    const owner = origin.current?.closest<HTMLElement>('.pi-side-chat');
    if (owner) return alignSideFooter(owner);
  }, [side, view.session.id, parent?.session.id]);

  // Keep the scroll shell directly under the chat area for quote navigation.
  const viewport = () => origin.current?.parentElement?.querySelector<HTMLElement>(
    ':scope > .pi-scroll-shell > .pi-chat-scroll',
  );
  function toggle() {
    const box = viewport();
    if (!open && box) {
      saved.current = box.scrollHeight - box.clientHeight - box.scrollTop < 2 ? 'latest' : box.scrollTop;
    }
    moved.current = true;
    setOpen(value => !value);
  }
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    const box = viewport();
    if (!box) return;
    box.scrollTop = open ? 0 : saved.current === 'latest' ? box.scrollHeight : saved.current;
    box.dispatchEvent(new Event('pi-quote-located'));
  }, [open]);

  if (!side) return children(view);
  return (
    <SideChatMessages.Provider value={true}>
      <div ref={origin} className="pi-side-source">
        {history && <button type="button" className="pi-side-origin" aria-expanded={open} onClick={toggle}>
          <Icon name="history" size={16} />
          <span>
            <strong>{history.title ? '来自「' + history.title + '」' : '来自原会话'}</strong>
            <small>历史消息与文件记录</small>
          </span>
          <span>{open ? '收起' : '展开'} <span aria-hidden="true">{open ? '⌃' : '⌄'}</span></span>
        </button>}
        {history?.empty && !open && <div className="pi-side-prompt">新问题</div>}
      </div>
      {children(history && !open ? { ...view, messages: history.recent } : view)}
      {onExcerpt && parent && view.session.parentId === parent.session.id &&
        view.session.workspace === parent.session.workspace && !view.session.archived && !parent.session.archived &&
        <SideExcerpt key={view.session.id} messages={history?.recent ?? view.messages}
          title={view.session.title} onExcerpt={onExcerpt} />}
    </SideChatMessages.Provider>
  );
}
