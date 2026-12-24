import type { InboxItem } from '../secretary-types';
import './inbox-thread.css';

const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function dateLabel(at: number) {
  const value = new Date(at);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const thatDay = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  return today === thatDay ? time.format(value) : `${day.format(value)} ${time.format(value)}`;
}

export function InboxThread({ item, onOpen }: { item: InboxItem; onOpen: (id: string) => void }) {
  const history = (item.history ?? []).slice(-6);
  const evidence = item.evidence ?? [];
  if (history.length === 0 && evidence.length < 2) return null;

  const previous = history.at(-1);
  const rescheduled = Boolean(previous?.deadline && item.deadline && previous.deadline !== item.deadline);
  const pending = Boolean(previous?.deadline && !item.deadline);
  const relation =
    item.relation === 'correction'
      ? rescheduled
        ? '截止改期'
        : '消息更正'
      : item.relation === 'resolved'
        ? '可能已解决'
        : rescheduled
          ? '截止改期'
          : pending
            ? '截止待核对'
            : '有新进展';
  const status =
    item.relation === 'correction'
      ? '新旧内容需核对'
      : item.relation === 'resolved'
        ? '请核对后标记完成'
        : pending
          ? '新消息未明确截止'
          : history.length
            ? '前后消息可对照'
            : '连续消息可核对';

  return (
    <details className={`inbox-thread inbox-thread-${item.relation ?? 'update'}`}>
      <summary>
        <span className="inbox-thread-relation">{relation}</span>
        <span className="inbox-thread-count">
          {evidence.length > 1 ? `本批 ${evidence.length} 条 · ` : ''}
          {status}
        </span>
        {rescheduled && (
          <span className="inbox-thread-deadline">
            {dateLabel(previous!.deadline!)} <span aria-hidden="true">→</span> {dateLabel(item.deadline!)}
          </span>
        )}
      </summary>
      <ol className="inbox-thread-events">
        {history.map((entry, index) => (
          <li className="inbox-thread-event is-history" key={`history-${entry.at}-${index}`}>
            <div className="inbox-thread-meta">
              <time dateTime={new Date(entry.at).toISOString()}>{dateLabel(entry.at)}</time>
              <span title={entry.sender}>{entry.sender}</span>
              <span>摘要</span>
              {entry.deadline && <span>截止 {dateLabel(entry.deadline)}</span>}
            </div>
            <p className="inbox-thread-summary">{entry.summary}</p>
            <blockquote className="inbox-thread-excerpt">
              <span className="inbox-thread-excerpt-label">原文</span>
              {entry.excerpt}
            </blockquote>
            {entry.draft && (
              <details>
                <summary>当时的草稿</summary>
                <p>{entry.draft}</p>
              </details>
            )}
            {entry.sessionId && (
              <button
                type="button"
                className="secretary-quiet-button"
                onClick={() => onOpen(entry.sessionId!)}
              >
                打开之前的会话
              </button>
            )}
          </li>
        ))}
        {evidence.map((entry, index) => (
          <li className="inbox-thread-event is-current" key={`evidence-${entry.at}-${index}`}>
            <div className="inbox-thread-meta">
              <time dateTime={new Date(entry.at).toISOString()}>{dateLabel(entry.at)}</time>
              <span title={entry.sender}>{entry.sender}</span>
              <span>本批原文</span>
            </div>
            <blockquote className="inbox-thread-excerpt">
              <span className="inbox-thread-excerpt-label">原文</span>
              {entry.excerpt}
            </blockquote>
          </li>
        ))}
      </ol>
    </details>
  );
}
