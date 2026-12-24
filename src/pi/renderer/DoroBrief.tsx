import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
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

function GenerateIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M8 1.75c.55 3.3 2.9 5.65 6.25 6.25-3.35.6-5.7 2.95-6.25 6.25C7.4 10.95 5.1 8.6 1.75 8 5.1 7.4 7.45 5.05 8 1.75Z"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function requestError(_error: unknown, fallback: string) {
  return fallback + '，请稍后重试。';
}

function formatDate(value?: string) {
  const text = value?.trim();
  if (!text) return '';
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = parts
    ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), 12)
    : new Date(text);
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

export function DoroBriefSettings({ ownerId, brief }: { ownerId: string; brief: BriefView }) {
  const id = useId();
  const [enabled, setEnabled] = useState(brief.enabled);
  const [time, setTime] = useState(brief.time);
  const [busy, setBusy] = useState<'save' | 'run' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  const dirty = enabled !== brief.enabled || time !== brief.time;
  const running = brief.status === 'running';

  useEffect(() => {
    setEnabled(brief.enabled);
    setTime(brief.time);
    setError('');
    setNotice('');
  }, [ownerId, brief.enabled, brief.time]);

  async function save() {
    if (pending.current || !validTime || !dirty) return;
    pending.current = true;
    setBusy('save');
    setError('');
    setNotice('');
    try {
      await window.friendPi.doroBrief({ ownerId, action: 'save', time, enabled });
      setNotice('定时设置已保存。');
    } catch (cause) {
      setError(requestError(cause, '保存失败'));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function generate() {
    if (pending.current || brief.status === 'running') return;
    pending.current = true;
    setBusy('run');
    setError('');
    setNotice('');
    try {
      await window.friendPi.doroBrief({ ownerId, action: 'run' });
    } catch (cause) {
      setError(requestError(cause, '生成失败'));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  return (
    <section className="doro-brief-settings" aria-labelledby={`${id}-title`}>
      <header className="doro-brief-settings-heading">
        <h3 id={`${id}-title`}>每日简报</h3>
        <button
          type="button"
          role="switch"
          className="doro-brief-switch"
          aria-checked={enabled}
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-schedule-note`}
          disabled={busy !== null}
          onClick={() => {
            setEnabled((value) => !value);
            setError('');
            setNotice('');
          }}
        />
      </header>
      <form onSubmit={submit}>
        <div className="doro-brief-time-row">
          <label htmlFor={`${id}-time`}>生成时间</label>
          <div className="doro-brief-time-actions">
            <input
              className="doro-brief-time-input"
              id={`${id}-time`}
              type="time"
              value={time}
              onChange={(event) => {
                setTime(event.target.value);
                setError('');
                setNotice('');
              }}
              required
              step={60}
              disabled={busy !== null}
              aria-invalid={!validTime}
              aria-describedby={`${id}-schedule-note${validTime ? '' : ` ${id}-time-error`}`}
            />
            <button
              className="doro-brief-save"
              type="submit"
              disabled={busy !== null || !dirty || !validTime}
            >
              {busy === 'save' ? '保存中' : '保存'}
            </button>
          </div>
        </div>
        {!validTime && (
          <p className="doro-brief-error" id={`${id}-time-error`} role="alert">
            请选择有效的 24 小时制时间。
          </p>
        )}
      </form>
      <p className="doro-brief-note" id={`${id}-schedule-note`}>
        Friend 在后台运行时每天生成一次。当天错过时间，重新打开会自动补做。
      </p>
      <p className="doro-brief-note">简报将用助理模型整理任务与已连接的日程标题和时间。</p>
      <div className="doro-brief-manual-row">
        <button
          className="doro-brief-generate"
          type="button"
          onClick={() => {
            void generate();
          }}
          disabled={busy !== null || running}
        >
          <GenerateIcon />
          {busy === 'run' || running ? '正在生成' : '立即生成'}
        </button>
        <span>无需开启定时</span>
      </div>
      <div className="doro-brief-feedback" aria-live="polite">
        {notice && (
          <p className="doro-brief-saved" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="doro-brief-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const retryPending = useRef(false);
  const text = brief.text ?? '';
  const running = brief.status === 'running' || pending;
  const date = formatDate(brief.date);
  const updated = formatUpdatedAt(brief.at);
  const longText = text.length > 120 || text.split('\n').length > 4;
  const hasMore = longText || brief.tasks.length > 2;

  useEffect(() => {
    setCollapsed(false);
    setShowAll(false);
    setError('');
  }, [ownerId, brief.date]);

  async function retry() {
    if (retryPending.current || brief.status === 'running') return;
    retryPending.current = true;
    setPending(true);
    setError('');
    try {
      await window.friendPi.doroBrief({ ownerId, action: 'run' });
    } catch (cause) {
      setError(requestError(cause, '重新生成失败'));
    } finally {
      retryPending.current = false;
      setPending(false);
    }
  }

  if (brief.status === 'idle' && !pending) return null;

  if (running) {
    return (
      <section className="doro-brief-result doro-brief-result-running" aria-label="每日简报" aria-busy="true">
        <p role="status" aria-live="polite">
          <span aria-hidden="true" />
          Doro 正在生成每日简报
        </p>
      </section>
    );
  }

  if (brief.status === 'failed') {
    return (
      <section className="doro-brief-result doro-brief-result-failed" aria-label="每日简报生成失败">
        <div className="doro-brief-failed-row">
          <p role="alert">{error || text || '每日简报未能生成。'}</p>
          <button
            type="button"
            className="doro-brief-retry"
            onClick={() => {
              void retry();
            }}
          >
            <GenerateIcon />
            重新生成
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="doro-brief-result" aria-labelledby={`${id}-title`}>
      <header className="doro-brief-result-heading">
        <h2 id={`${id}-title`}>每日简报</h2>
        {date && <time dateTime={brief.date}>{date}</time>}
        <button
          className="doro-brief-collapse"
          type="button"
          aria-expanded={!collapsed}
          aria-controls={`${id}-content`}
          aria-label={collapsed ? '展开每日简报' : '收起每日简报'}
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
            aria-label="简报正文"
          >
            {text}
          </div>
        ) : (
          <p className="doro-brief-empty-text" id={`${id}-text`}>
            简报正文为空。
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
