import { useEffect, useId, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import { Icon } from '../../renderer/Icons';
import { PersonalDecisionList } from './PersonalDecisionList';
import { countPendingDecisions } from './personal-decision-feed';
import type { PersonalDecisionFeed } from './personal-decision-feed';

export function PersonalStatusStrip({
  ownerId,
  feed,
  progress,
  supplying,
  reference,
  onPick,
}: {
  ownerId: string;
  feed: PersonalDecisionFeed;
  progress?: string;
  supplying?: string;
  reference?: string;
  onPick: (decision: PersonalDecision) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const decisions = feed.status === 'ready'
    ? feed.decisions
    : feed.status === 'unavailable'
      ? feed.retainedDecisions
      : undefined;
  const pendingCount = feed.status === 'ready'
    ? feed.count
    : feed.status === 'loading'
      ? feed.count ?? 0
      : decisions ? countPendingDecisions(decisions) : 0;
  const missing = decisions?.filter(d => d.state === 'pending' && d.kind === 'missing');
  const primary = decisions?.find(d => d.matterId && reference === 'matter:' + d.matterId) ??
    missing?.[0] ?? decisions?.[0];
  const note = progress?.trim();
  const hasWork = pendingCount > 0 || !!decisions?.length || feed.status === 'unavailable';
  const more = primary ? Math.max(0, Math.max(pendingCount, decisions?.length ?? 0) - 1) : 0;
  const project = primary?.inputProject;
  const sameName = project && missing?.some(d => d.inputProject !== project &&
    d.inputProject?.split('/').pop() === project.split('/').pop());
  const summary = primary?.kind === 'missing' && primary.paths?.length && !sameName
    ? '等你补充 ' + primary.paths.join('、')
    : (project ? project.split('/').slice(sameName ? -2 : -1).join(' / ') + ' · ' + primary?.title : primary?.title) ?? (hasWork
    ? pendingCount > 0
      ? `待我处理 ${pendingCount} 项`
      : feed.status === 'unavailable' ? '待处理决定暂不可用' : '待核实决定'
    : note ?? '');

  useEffect(() => {
    if (!hasWork) setExpanded(false);
  }, [hasWork]);

  if (!hasWork && !note) return null;
  if (supplying && primary?.id === supplying && !more && !expanded && !note) return null;

  return (
    <section className="pa-status" aria-label="个人助理状态">
      {hasWork && (
        <div id={contentId} className="pa-status-content" hidden={!expanded}>
          <PersonalDecisionList ownerId={ownerId} feed={feed} />
        </div>
      )}
      <div className="pa-status-row">
        {hasWork ? (
          <button
            type="button"
            className="pa-status-toggle"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => setExpanded(value => !value)}
          >
            <Icon name={primary?.kind === 'missing' ? 'file' : 'chat'} size={14} />
            <span className="pa-status-summary" title={primary?.title}>{summary} {expanded ? "⌃" : "⌄"}</span>
            {more > 0 && <span className="pa-status-more">还有 {more} 项</span>}
          </button>
        ) : (
          <span className="pa-status-toggle" role="status">{summary}</span>
        )}
        {hasWork && note && <span className="pa-status-progress" role="status">{note}</span>}
        {feed.status === 'ready' && primary?.kind === 'missing' && primary.state === 'pending' && primary.id !== supplying && (
          <button
            type="button"
            className="pa-status-supplement"
            title={primary.inputProject || primary.title}
            onClick={() => { setExpanded(false); onPick(primary); }}
          >
            <Icon name="plus" size={14}/>从对话补件
          </button>
        )}
      </div>
    </section>
  );
}
