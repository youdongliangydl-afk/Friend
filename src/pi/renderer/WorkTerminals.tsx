import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '../shared';
import { TerminalPanel, type TerminalPanelProps } from './Terminal';
import { ordinaryWorkDisplay } from './work-preview-model';

type Owner = Pick<Session, 'id' | 'workspace'>;
type Props = Omit<TerminalPanelProps, 'sessionId' | 'open'> & {
  sessions: Session[];
  current?: Owner;
  slot: HTMLDivElement | null;
};

/** Keep one xterm instance per opened Work session, even while its workbench is unmounted.
 * Only the visible session is attached to the document. No keystrokes or output are replayed. */
export function WorkTerminals({ sessions, current, slot, hidden, onClose, ...appearance }: Props) {
  const [opened, setOpened] = useState<Owner[]>([]);
  const attached = current && slot?.isConnected && slot.dataset.terminalOwner === current.id ? slot : null;
  useLayoutEffect(() => {
    setOpened(previous => {
      const next = previous.filter(owner => sessions.some(s =>
        s.id === owner.id && s.workspace === owner.workspace && ordinaryWorkDisplay(s)));
      if (attached && current && !next.some(s => s.id === current.id) && sessions.some(s =>
        s.id === current.id && s.workspace === current.workspace && ordinaryWorkDisplay(s))) {
        next.push({ id: current.id, workspace: current.workspace });
        return next;
      }
      return previous.length === next.length ? previous : next;
    });
  }, [sessions, attached, current?.id, current?.workspace]);

  return opened.map(owner => {
    const active = owner.id === current?.id && owner.workspace === current.workspace;
    return <RetainedTerminal key={JSON.stringify([owner.id, owner.workspace])}
      sessionId={owner.id} slot={active ? attached : null} hidden={!active || hidden} open
      onClose={() => {
        setOpened(items => items.filter(item => item !== owner));
        if (active) onClose();
      }} {...appearance} />;
  });
}

function RetainedTerminal({ slot, ...props }: TerminalPanelProps & { slot: HTMLDivElement | null }) {
  const [container] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    if (!slot) return;
    slot.appendChild(container);
    return () => container.remove();
  }, [slot, container]);
  return createPortal(<TerminalPanel {...props} />, container);
}
