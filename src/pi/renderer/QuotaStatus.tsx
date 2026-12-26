import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Action, Session } from '../shared';
import type { Act } from './Conversation';
import './quota-status.css';

type Quota = NonNullable<Session['quota']>;

const stateLabel: Record<Quota['state'], string> = {
  waiting: '额度等待中',
  confirm: '待确认继续',
  blocked: '自动继续已暂停',
};

function useQuotaClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const refresh = () => setNow(Date.now());
    refresh();
    const timer = window.setInterval(refresh, 1000);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [active]);
  return now;
}

function RecoveryTime({ resetAt, now }: { resetAt: number; now: number }) {
  const date = new Date(resetAt);
  if (!Number.isFinite(date.getTime()) || resetAt <= 0) return <span>恢复时间未知</span>;
  const today = new Date(now);
  const day =
    date.toDateString() === today.toDateString()
      ? '今天'
      : date.toLocaleDateString('zh-CN', {
          year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
          month: 'numeric',
          day: 'numeric',
        });
  const time = date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const seconds = Math.max(0, Math.ceil((resetAt - now) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const duration = `${days ? `${days} 天 ` : ''}${hours ? `${hours} 小时 ` : ''}${minutes || hours || days ? `${minutes} 分 ` : ''}${remainder} 秒`;
  return (
    <span className="pi-quota-timing">
      <span>
        恢复时间{' '}
        <time dateTime={date.toISOString()}>
          {day} {time}
        </time>
      </span>
      <span className="pi-quota-countdown">{seconds ? `剩余 ${duration}` : '恢复时间已到'}</span>
    </span>
  );
}

function useQuotaActions(act: Act) {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  async function dispatch(action: Action) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await act(action);
    } catch {
      // The application displays the dispatch error in its error bar.
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return { busy, dispatch };
}

export function QuotaStatus({ session, act }: { session: Session; act: Act }) {
  const quota = session.quota;
  const now = useQuotaClock(!!quota);
  const { busy, dispatch } = useQuotaActions(act);
  const [retryToken, setRetryToken] = useState<string>();
  const retrying = !!retryToken && retryToken === quota?.token;
  const retryButton = useRef<HTMLButtonElement>(null);
  if (!quota) return null;

  const confirm = quota.state === 'confirm';
  const blocked = quota.state === 'blocked';
  const detail = confirm
    ? '这是重启前的待继续会话，确认后将按顺序自动继续。'
    : blocked
      ? quota.reason || '当前会话需要手动继续。'
      : quota.reason || '恢复时间到后按顺序自动继续。';
  function closeRetry() {
    setRetryToken(undefined);
    retryButton.current?.focus();
  }
  return (
    <section
      className={`pi-quota-status is-${quota.state}`}
      aria-label="模型额度状态"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && retrying) {
          event.preventDefault();
          event.stopPropagation();
          closeRetry();
        }
      }}
    >
      <div className="pi-quota-line">
        <span className="pi-quota-state-icon">
          <Icon name="history" size={17} />
        </span>
        <div className="pi-quota-copy">
          <strong className="pi-quota-heading">模型额度 · {stateLabel[quota.state]}</strong>
          <RecoveryTime resetAt={quota.resetAt} now={now} />
        </div>
        <div className="pi-quota-actions">
          {confirm ? (
            <button
              className="pi-quota-primary"
              disabled={busy || !quota.token}
              onClick={() => void dispatch({ type: 'quotaConfirm', ids: [session.id], tokens: [quota.token!] })}
            >
              确认继续
            </button>
          ) : (
            <button
              ref={retryButton}
              disabled={busy || !quota.token}
              aria-expanded={retrying}
              onClick={() => setRetryToken(retrying ? undefined : quota.token)}
            >
              {blocked ? '立即继续' : '提前尝试'}
            </button>
          )}
          <button
            disabled={busy || !quota.token}
            onClick={() => void dispatch({ type: 'quota', id: session.id, op: 'cancel', token: quota.token })}
          >
            取消自动继续
          </button>
        </div>
      </div>
      <p className="pi-quota-help">{detail} 发送新消息也会退出自动继续。</p>
      {retrying && (
        <div className="pi-quota-retry">
          <span>
            {quota.resetAt > now ? '额度可能尚未恢复，确定现在尝试继续吗？' : '确定现在尝试继续此会话吗？'}
          </span>
          <div className="pi-quota-actions">
            <button
              className="pi-quota-primary"
              disabled={busy || !quota.token}
              onClick={() => {
                setRetryToken(undefined);
                void dispatch({ type: 'quota', id: session.id, op: 'resume', token: retryToken });
              }}
            >
              确认立即继续
            </button>
            <button disabled={busy} onClick={closeRetry}>
              返回
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export function QuotaInbox({
  sessions,
  act,
  openSession,
  selectedId,
}: {
  sessions: Session[];
  act: Act;
  openSession: (id: string) => void;
  selectedId?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const pending = sessions
    .filter((session) => !session.archived && !!session.quota)
    .sort((left, right) => left.quota!.queuedAt - right.quota!.queuedAt);
  const shown = pending.filter((session) => session.id !== selectedId || session.quota!.state === 'confirm');
  const confirmations = shown.filter((session) => session.quota!.state === 'confirm');
  const waiting = shown.filter((session) => session.quota!.state === 'waiting');
  const blocked = shown.filter((session) => session.quota!.state === 'blocked');
  const sequence = pending.filter((session) => session.quota!.state === 'waiting');
  const now = useQuotaClock(open && !!shown.length);
  const { busy, dispatch } = useQuotaActions(act);
  if (!shown.length) return null;

  const summary = [
    confirmations.length ? `${confirmations.length} 个会话待确认继续` : '',
    waiting.length ? `${waiting.length} 个会话等待额度恢复` : '',
    blocked.length ? `${blocked.length} 个会话已暂停` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section
      className={'pi-quota-inbox' + (confirmations.length ? ' has-confirmations' : '')}
      aria-label="额度等待队列"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        className="pi-quota-inbox-trigger"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="pi-quota-state-icon">
          <Icon name="history" size={17} />
        </span>
        <span className="pi-quota-inbox-summary">{summary}</span>
        <span className="pi-quota-disclosure">
          {open ? '收起' : '查看队列'} <span aria-hidden="true">{open ? '⌃' : '⌄'}</span>
        </span>
      </button>
      {open && (
        <div id={panelId} className="pi-quota-inbox-panel">
          <div className="pi-quota-inbox-intro">
            <span>
              {confirmations.length
                ? '确认重启前的待继续会话后，它们将按顺序自动继续。'
                : '会话将在恢复时间到后按顺序自动继续。'}
            </span>
            {confirmations.length > 0 && (
              <button
                className="pi-quota-primary"
                disabled={busy || confirmations.some((session) => !session.quota?.token)}
                onClick={() =>
                  void dispatch({
                    type: 'quotaConfirm',
                    ids: confirmations.map((session) => session.id),
                    tokens: confirmations.map((session) => session.quota!.token!),
                  })
                }
              >
                全部确认（{confirmations.length}）
              </button>
            )}
          </div>
          <ul className="pi-quota-list">
            {shown.map((session) => {
              const quota = session.quota!;
              const label = session.title || '新会话';
              return (
                <li className="pi-quota-item" key={session.id} data-session-id={session.id}>
                  <div className="pi-quota-item-copy">
                    <div className="pi-quota-item-heading">
                      {quota.state === 'waiting' && (
                        <span className="pi-quota-position">第 {sequence.indexOf(session) + 1} 项</span>
                      )}
                      <span className="pi-quota-item-title" title={label}>
                        {label}
                      </span>
                      <span className={`pi-quota-item-state is-${quota.state}`}>
                        {stateLabel[quota.state]}
                      </span>
                    </div>
                    <RecoveryTime resetAt={quota.resetAt} now={now} />
                    {quota.reason && <span className="pi-quota-item-reason">{quota.reason}</span>}
                  </div>
                  <div className="pi-quota-actions">
                    <button aria-label={`查看会话：${label}`} onClick={() => openSession(session.id)}>
                      查看会话
                    </button>
                    {quota.state === 'confirm' && (
                      <button
                        className="pi-quota-primary"
                        aria-label={`确认继续：${label}`}
                        disabled={busy || !quota.token}
                        onClick={() => void dispatch({ type: 'quotaConfirm', ids: [session.id], tokens: [quota.token!] })}
                      >
                        确认继续
                      </button>
                    )}
                    <button
                      aria-label={`取消自动继续：${label}`}
                      disabled={busy || !quota.token}
                      onClick={() => void dispatch({ type: 'quota', id: session.id, op: 'cancel', token: quota.token })}
                    >
                      取消自动继续
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
