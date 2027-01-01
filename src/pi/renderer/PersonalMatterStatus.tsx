import { Icon } from '../../renderer/Icons';
import type { PersonalDecision } from '../personal-board-contract';
import type { Message, Task } from '../shared';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';
import { displayName, matterName, matterProgress, matterReports, type MatterReport } from './personal-matter-view';

export const statusAnchor = (key: string) => 'matter-status-' + key;

type Card = {
  group: MatterGroup;
  status: ReturnType<typeof matterProgress>;
  asks: PersonalDecision[];
  report?: MatterReport;
};

/** One display-only slot per open assignment. No progress messages are sent to the
 * model or saved in the transcript. Completed assignments use the original report. */
export function matterTimeline(messages: Message[], groups: MatterGroup[], reports: ReadonlyMap<string, ReceiptCard[]>,
  reportTimes: ReadonlyMap<string, number>, decisions: readonly PersonalDecision[], unavailable: readonly string[] = []) {
  const cards = new Map<string, Card>();
  const versions = matterReports(groups, reports, reportTimes);
  const additions: Message[] = [];
  const existing = new Set(messages.map(m => m.id));
  for (const group of groups) {
    const id = statusAnchor(group.key);
    if (existing.has(id) || !group.tasks.length || unavailable.includes(group.id) ||
      group.tasks.some(task => task.handoff || task.takeover || task.projectParticipation?.withdrawn)) continue;
    const asks = decisions.filter(d => !!d.matterId && 'matter:' + d.matterId === group.key);
    const history = versions.get(group.key) ?? [];
    const latest = history.find(v => !v.archived);
    const status = matterProgress(group, asks, latest ?? history[0]);
    if (!asks.length && (['已完成', '已取消', '已停止'].includes(status.label) ||
      (latest && group.tasks.every(task => ['done', 'failed', 'stopped', 'cancelled', 'missed'].includes(task.status))))) continue;
    const at = Math.min(...group.tasks.map(task => task.created));
    if (!Number.isFinite(at)) continue;
    const report = latest && {
      ...latest,
      files: latest.files.filter(({ task, file }) => task.status === 'done' && !task.needsVerification &&
        file.snapshotAvailable === true && (!task.currentRunId || file.runId === task.currentRunId)),
    };
    cards.set(id, { group, status, asks, report });
    additions.push({ id, at, role: 'assistant', text: matterName(group) });
  }
  if (!additions.length) return { messages, cards };
  additions.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const timeline: Message[] = [];
  let index = 0;
  for (const message of messages) {
    while (index < additions.length && additions[index].at < message.at) timeline.push(additions[index++]);
    timeline.push(message);
  }
  return { messages: timeline.concat(additions.slice(index)), cards };
}

export function PersonalMatterStatus({ card, onOpen, onQuote, onFile }: {
  card: Card;
  onFile?: (task: Task, file: TaskFile, reportId: string) => void;
  onOpen: (key: string) => void;
  onQuote: (key: string) => void;
}) {
  const { group, status, asks, report } = card;
  const check = report?.verification;
  const conclusion = report?.complete && check?.state === 'verified' ? check.conclusion : undefined;
  const limitation = check?.limitations.find(item => item !== status.text);
  const next = check?.nextStep;
  const id = statusAnchor(group.key);
  const missing = asks.some(d => d.kind === 'missing' && d.state === 'pending');
  return <article id={'msg-' + id} data-message-id={id} className="personal-matter-status">
    <header><strong>{matterName(group)}</strong><span className="pa-matter__status" data-status={status.label}>{status.label}</span></header>
    {conclusion && conclusion !== status.text && <p>{conclusion}</p>}
    {onFile && report?.files.map(({ task, file }) => (
      <button key={JSON.stringify([task.id, file.version, file.path])} type="button"
        onClick={() => onFile(task, file, report.id)}>
        <Icon name="file" size={15} />{displayName(file.path)}
      </button>
    ))}
    {!conclusion && asks.length > 0 && <p>{status.text}</p>}
    {limitation && <p>{limitation}</p>}
    {next && next !== limitation && next !== status.text && <p>{next}</p>}
    <footer>
      {missing && <button type="button" onClick={() => onQuote(group.key)}>现在补充</button>}
      <button type="button" onClick={() => onOpen(group.key)}>查看事项<Icon name="forward" size={14} /></button>
    </footer>
  </article>;
}
