import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '../shared';
import { TerminalPanel, type TerminalPanelProps } from './Terminal';
import { ordinaryWorkDisplay } from './work-preview-model';
import { terminalLayout, terminalOwnerKey, type TerminalLayouts, type TerminalOwner } from './work-terminal-layout';

type Props = Pick<TerminalPanelProps, 'shortcut' | 'codeFont' | 'codeSize' | 'hidden' | 'focusRequest'> & {
  sessions: readonly Session[];
  layouts: TerminalLayouts;
  current?: TerminalOwner;
  slot: HTMLDivElement | null;
  onClose: (owner: TerminalOwner) => void;
  onHide: () => void;
  onMove: () => void;
  onResizeBottom: (height: number) => void;
};

/** Keep one xterm instance per opened Work session, even while its workbench is unmounted.
 * Only the visible session is attached to the document. No keystrokes or output are replayed. */
export function WorkTerminals({
  sessions, layouts, current, slot, hidden, focusRequest, onClose, onHide, onMove, onResizeBottom, ...appearance
}: Props) {
  const attached = current && slot?.isConnected && slot.dataset.terminalOwner === terminalOwnerKey(current) ? slot : null;
  if (!layouts.size) return null;
  return sessions.map(owner => {
    if (!ordinaryWorkDisplay(owner)) return null;
    const layout = terminalLayout(layouts, owner);
    if (layout.visibility === 'closed') return null;
    const active = owner.id === current?.id && owner.workspace === current.workspace;
    return <RetainedTerminal key={terminalOwnerKey(owner)}
      sessionId={owner.id} slot={active ? attached : null}
      hidden={!active || !attached || hidden || layout.visibility === 'hidden'} open
      launch={layout.launch} focusRequest={active ? focusRequest : undefined}
      placement={layout.placement} bottomHeight={layout.bottomHeight}
      onResizeBottom={onResizeBottom} onHide={onHide} onMove={onMove}
      onClose={() => onClose(owner)} {...appearance} />;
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
