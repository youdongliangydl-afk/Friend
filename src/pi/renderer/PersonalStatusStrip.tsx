import { useId, useRef, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import { Icon } from '../../renderer/Icons';
import { PersonalDecisionList } from './PersonalDecisionList';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import { decisionSummary, matterName, personalMatterGroups } from './personal-matter-view';
import type { MatterGroup } from './assistant-desk';
import { canDraftAnswer } from './personal-reply';

type Props = {
  ownerId: string;
  feed: PersonalDecisionFeed;
  groups?: MatterGroup[];
  progress?: string;
  supplying?: string;
  reference?: string;
  onQuote?: (matterId: string) => void;
  onAnswer?: (decision: PersonalDecision) => void;
  onPick: (decision: PersonalDecision) => void;
};

type Panel = { owner: string; decisionId?: string; receipt?: string };

export function PersonalStatusStrip({ ownerId, feed, groups, supplying, reference, onQuote, onAnswer, onPick }: Props) {
  const [panel, setPanel] = useState<Panel>();
  const contentId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  // Never display cached titles, comparisons or actions after a failed fresh read.
  if (feed.status === 'unavailable') return (
    <section className="pa-status pa-status-strip" aria-label="待办">
      <div className="pa-status-row"><span className="pa-status-summary">暂时无法读取待办</span>
        <button type="button" disabled={feed.refreshing} onClick={feed.reload}>
          {feed.refreshing ? '正在重试…' : '重试'}
        </button>
      </div>
    </section>
  );
  const decisions = feed.status === 'ready' ? feed.decisions ?? [] : [];
  const current = panel?.owner === ownerId ? panel : undefined;
  const selected = decisions.find(d => d.id === current?.decisionId);
  const compactMissing = selected?.kind === 'missing' && selected.state === 'pending' &&
    selected.choices.length === 1 && selected.choices[0].id === 'ready' && selected.compare?.state !== 'uncertain';
  const multiple = decisions.length > 1;
  const menu = multiple && current && !current.decisionId && !current.receipt;
  const open = menu || selected || current?.receipt;
  const linked = decisions.filter(d => d.matterId && reference === 'matter:' + d.matterId);
  const active = multiple ? linked.length === 1 ? linked[0] : undefined : decisions[0];
  const busy = feed.status !== 'ready' || !!feed.refreshing;
  const matters = groups && personalMatterGroups(groups);
  const selectedGroup = selected && matters?.find(group => group.key === 'matter:' + selected.matterId);
  const label = (d: PersonalDecision) => {
    const item = matters?.find(m => m.key === 'matter:' + d.matterId);
    return (item ? matterName(item) + ' · ' : '') + decisionSummary(d);
  };
  const pickable = (d: PersonalDecision) => d.state === 'pending' && d.kind === 'missing' && d.id !== supplying;
  const showOptions = (d: PersonalDecision) => setPanel({ owner: ownerId, decisionId: d.id });
  function choose(d: PersonalDecision) {
    if (busy) return;
    const direct = d.matterId && (!matters || matters.some(g => g.key === 'matter:' + d.matterId));
    if (direct && onAnswer && canDraftAnswer(d)) {
      setPanel(undefined);
      onAnswer(d);
      return;
    }
    if (d.kind === 'missing' && d.state === 'pending') return showOptions(d);
    if (direct && d.matterId) onQuote?.(d.matterId);
    const shared = decisions.some(other => other.id !== d.id && other.matterId === d.matterId);
    if (!direct || !onQuote || shared || d.state !== 'pending' || !d.chatReply || d.kind === 'project') showOptions(d);
    else setPanel(undefined);
  }
  function close() {
    setPanel(undefined);
    toggle.current?.focus({ preventScroll: true });
  }
  function supplement(d: PersonalDecision) {
    return <button type="button" className="pa-status-supplement" disabled={busy} onClick={() => {
      setPanel(undefined);
      onPick(d);
    }} title="从对话补件"><Icon name="plus" size={14}/>选择文件</button>;
  }
  // A ticket resolved elsewhere disappears silently. Keep a receipt only for
  // the choice made in this still-open form, never under a different decision.
  if (!current?.receipt && (!decisions.length || (!multiple && active?.kind === 'missing' && active.id === supplying)))
    return null;
  return (
    <section className="pa-status pa-status-strip" aria-label="待我处理" onKeyDown={event => {
      if (event.key === 'Escape' && open && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        close();
      }
    }}>
      {menu && <ul className="pa-status-content pa-pending-list" id={contentId}>
        {decisions.map(d => <li key={d.id}>
          <button type="button" disabled={busy} title={label(d)} onClick={() => choose(d)}>
            <Icon name={d.kind === 'missing' ? 'file' : d.chatReply ? 'chat' : 'shield'} size={16} />
            <span>{label(d)}</span><Icon name="forward" size={14} />
          </button>
        </li>)}
      </ul>}
      {current?.receipt && <div className="pa-decision-heading" id={contentId}>
        <span role="status">{current.receipt}</span>
        <button type="button" aria-label="关闭提示" onClick={close}>关闭</button>
      </div>}
      {selected && <div id={contentId} className="pa-status-content pa-decision-list">
        {!compactMissing && <div className="pa-decision-heading">
          <strong>{label(selected)}</strong>
          <button type="button" onClick={close} aria-label="收起待办详情">收起</button>
        </div>}
        {!compactMissing && pickable(selected) && supplement(selected)}
        <PersonalDecisionList key={ownerId} ownerId={ownerId} feed={feed} selectedId={selected.id}
          missing={compactMissing ? {
            matter: selectedGroup ? matterName(selectedGroup) : '待补资料',
            pick: pickable(selected) ? () => { close(); onPick(selected); } : undefined, close,
          } : undefined}
          onResolved={receipt => setPanel(value => value === current ? { owner: ownerId, receipt } : value)} />
      </div>}
      {!!decisions.length && !compactMissing && <div className="pa-status-row">
        <button type="button" ref={toggle} className="pa-status-toggle" disabled={busy}
          aria-expanded={multiple || !!open ? !!open : undefined} aria-controls={open ? contentId : undefined}
          onClick={() => {
            if (open && !multiple) close();
            else if (multiple) setPanel(menu ? undefined : { owner: ownerId });
            else choose(decisions[0]);
          }}>
          <span className="pa-status-dot" aria-hidden="true" />
          <span className="pa-status-summary">{multiple ? '待我处理 · ' + decisions.length : label(decisions[0])}</span>
          <Icon name="forward" size={13} />
        </button>
        {active && !open && pickable(active) && supplement(active)}
        {active && !open && !(onAnswer && canDraftAnswer(active)) && (active.chatReply || multiple) && <button type="button" className="pa-status-options"
          aria-label="查看待办选项" title="查看待办选项" disabled={busy} onClick={() => showOptions(active)}>···</button>}
      </div>}
    </section>
  );
}
