import { createContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { Session, View } from '../shared';
import './side-chat-history.css';

type Props = { active: boolean; view: View; parent?: View; sessions: Session[]; children: (view: View) => ReactNode };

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

export function SideChatHistory({ active, view, parent, children }: Props) {
  const origin = useRef<HTMLDivElement>(null);
  const side = active && view.session.kind === 'chat' && !view.session.isChild;
  useLayoutEffect(() => {
    const owner = origin.current?.closest<HTMLElement>('.pi-side-chat');
    if (owner) return alignSideFooter(owner);
  }, [side, view.session.id, parent?.session.id]);
  if (!side) return children(view);
  return (
    <SideChatMessages.Provider value={true}>
      <div ref={origin} className="pi-side-source" hidden />
      {children(view)}
    </SideChatMessages.Provider>
  );
}
