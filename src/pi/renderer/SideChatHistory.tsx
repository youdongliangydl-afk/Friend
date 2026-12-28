import { useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Session, View } from '../shared';
import { sideHistory } from './side-history';
import './side-chat-history.css';

type Props = { active: boolean; view: View; parent?: View; sessions: Session[]; children: (view: View) => ReactNode };

export function SideChatHistory({ active, view, parent, sessions, children }: Props) {
  const [open, setOpen] = useState(false);
  const history = active && sideHistory(view, sessions, parent);
  if (!history) return children(view);
  const fresh = !open && history.empty;
  return (
    <>
      <button type="button" className="pi-side-origin" aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <Icon name="history" size={17} />
        <span>
          <strong>{history.title ? '来自「' + history.title + '」' : '来自原会话'}</strong>
          <small>历史消息与文件记录</small>
        </span>
        <span>{open ? '收起' : '展开'} <span aria-hidden="true">{open ? '⌃' : '⌄'}</span></span>
      </button>
      {fresh
        ? <div className="pi-side-prompt">新问题</div>
        : children(open ? view : { ...view, messages: history.recent })}
    </>
  );
}
