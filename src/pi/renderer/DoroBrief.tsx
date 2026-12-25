import { useEffect, useId, useState } from 'react';
import type { BriefView } from '../doro-brief';
import './doro-brief.css';

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d={expanded ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'}
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatDate(value?: string) {
  const text = value?.trim();
  if (!text) return '';
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = parts ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), 12) : new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(date);
}

function formatUpdatedAt(value?: number) {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return {
    dateTime: date.toISOString(),
    label: new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date),
  };
}

export function DoroBriefResult({
  ownerId,
  brief,
  onOpen,
}: {
  ownerId: string;
  brief: BriefView;
  onOpen: (id: string) => void;
}) {
  const id = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const text = brief.text ?? '';
  const running = brief.status === 'running';
  const date = formatDate(brief.date);
  const updated = formatUpdatedAt(brief.at);
  const longText = text.length > 120 || text.split('\n').length > 4;
  const hasMore = longText || brief.tasks.length > 2;

  useEffect(() => {
    setCollapsed(false);
    setShowAll(false);
  }, [ownerId, brief.date]);

  if (brief.status === 'idle') return null;

  if (running) {
    return (
      <section className="doro-brief-result doro-brief-result-running" aria-label="动态摘要" aria-busy="true">
        <p role="status" aria-live="polite">
          <span aria-hidden="true" />
          个人助理正在生成动态摘要
        </p>
      </section>
    );
  }

  if (brief.status === 'failed') {
    return (
      <section className="doro-brief-result doro-brief-result-failed" aria-label="动态摘要生成失败">
        <div className="doro-brief-failed-row">
          <p role="alert">本次动态摘要未能生成。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="doro-brief-result" aria-labelledby={`${id}-title`}>
      <header className="doro-brief-result-heading">
        <h2 id={`${id}-title`}>动态摘要</h2>
        {date && <time dateTime={brief.date}>{date}</time>}
        <button
          className="doro-brief-collapse"
          type="button"
          aria-expanded={!collapsed}
          aria-controls={`${id}-content`}
          aria-label={collapsed ? '展开动态摘要' : '收起动态摘要'}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? '展开' : '收起'}
          <Chevron expanded={!collapsed} />
        </button>
      </header>
      <div className="doro-brief-result-meta">
        {updated && (
          <span>
            更新于 <time dateTime={updated.dateTime}>{updated.label}</time>
          </span>
        )}
      </div>
      <div className="doro-brief-result-content" id={`${id}-content`} hidden={collapsed}>
        {text ? (
          <div
            id={`${id}-text`}
            className={`doro-brief-text${longText && !showAll ? ' is-preview' : ''}`}
            aria-label="摘要正文"
          >
            {text}
          </div>
        ) : (
          <p className="doro-brief-empty-text" id={`${id}-text`}>
            摘要正文为空。
          </p>
        )}
        {brief.tasks.length > 0 && (
          <div className="doro-brief-tasks" id={`${id}-tasks`} role="group" aria-label="相关任务">
            <span className="doro-brief-tasks-label">相关任务</span>
            <div className="doro-brief-task-list">
              {(showAll ? brief.tasks : brief.tasks.slice(0, 2)).map((task) => (
                <button
                  type="button"
                  key={task.id}
                  className="doro-brief-task"
                  onClick={() => onOpen(task.id)}
                  aria-label={`打开相关任务：${task.title}`}
                >
                  <span>{task.title}</span>
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path
                      d="m6 4 4 4-4 4"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              ))}
            </div>
          </div>
        )}
        {hasMore && (
          <button
            className="doro-brief-more"
            type="button"
            aria-expanded={showAll}
            aria-controls={`${id}-text${brief.tasks.length > 2 ? ` ${id}-tasks` : ''}`}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll ? '收起全文' : longText ? '展开全文' : `查看其余 ${brief.tasks.length - 2} 项任务`}
            <Chevron expanded={showAll} />
          </button>
        )}
      </div>
    </section>
  );
}
