import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import './doro-calendar.css';

type CalendarAction = 'read' | 'choose' | 'disconnect';

import type { CalendarState } from '../doro-calendar';

function messageOf(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^.*Error: /, '').trim() || '操作未完成，请重试。';
}

function formatTime(date: Date) {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

function formatEvent(event: CalendarState['events'][number]) {
  const start = new Date(event.start);
  const end = new Date(event.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return '时间待定';
  const day = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).format(start);
  if (event.allDay) return `${day} · 全天`;
  const range = `${formatTime(start)}–${formatTime(end)}`;
  if (start.toDateString() === end.toDateString()) return `${day} · ${range}`;
  const endDay = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(end);
  return `${day} · ${formatTime(start)} 至 ${endDay} ${formatTime(end)}`;
}

function formatCheckedAt(timestamp: number) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const day = sameDay
    ? ''
    : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date) + ' ';
  return `更新于 ${day}${formatTime(date)}`;
}

export function DoroCalendar({ ownerId }: { ownerId: string }) {
  const [snapshot, setSnapshot] = useState<CalendarState | null>(null);
  const [pending, setPending] = useState<CalendarAction | null>(null);
  const [failure, setFailure] = useState<{ action: CalendarAction; message: string } | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const mounted = useRef(true);
  const latestOwner = useRef(ownerId);
  latestOwner.current = ownerId;

  // Queue the initial read behind any previous owner's unfinished host request.
  // Calls always use the latest owner and ignore stale responses.
  useEffect(() => {
    setSnapshot(null);
    setFailure(null);
  }, [ownerId]);

  const run = useCallback(
    async (action: CalendarAction) => {
      if (inFlight.current) return inFlight.current;
      const requestOwner = ownerId;
      const request = (async () => {
        if (mounted.current) {
          setPending(action);
          setFailure(null);
        }
        try {
          // Yield once so a synchronous host error follows the same retry path.
          const next = await Promise.resolve().then(() =>
            window.friendPi.doroCalendar({ ownerId: requestOwner, action }),
          );
          if (mounted.current && latestOwner.current === requestOwner) {
            setSnapshot(next);
            window.dispatchEvent(new Event('doro-calendar-changed'));
          }
        } catch (error) {
          if (mounted.current && latestOwner.current === requestOwner) {
            setFailure({ action, message: messageOf(error) });
          }
        } finally {
          inFlight.current = null;
          if (mounted.current && latestOwner.current === requestOwner) setPending(null);
        }
      })();
      inFlight.current = request;
      return request;
    },
    [ownerId],
  );

  useEffect(() => {
    mounted.current = true;
    void run('read');
    return () => {
      mounted.current = false;
    };
  }, [ownerId, run]);

  const busy = pending !== null;
  const connected = snapshot?.connected === true;
  const events = snapshot?.events ?? [];
  const checkedAt = snapshot?.checkedAt === undefined ? '' : formatCheckedAt(snapshot.checkedAt);

  return (
    <section className="doro-calendar" aria-labelledby="doro-calendar-heading" aria-busy={busy}>
      <div className="pia-setting-heading">
        <h3 id="doro-calendar-heading">本机日历</h3>
        <span className="doro-calendar-badge">只读 .ics</span>
      </div>
      <div className="pia-setting-group doro-calendar-group">
        <div className="doro-calendar-main">
          <span className="doro-calendar-icon" aria-hidden="true">
            <Icon name="schedule" size={20} />
          </span>
          <div className="doro-calendar-content">
            {!snapshot && !failure ? (
              <p className="doro-calendar-loading" role="status">
                正在读取日历设置…
              </p>
            ) : connected && snapshot ? (
              <>
                <div className="doro-calendar-file">
                  <span
                    className={`doro-calendar-dot${snapshot.warning ? ' has-warning' : ''}`}
                    aria-hidden="true"
                  />
                  <strong title={snapshot.fileName}>{snapshot.fileName || '已选择的日历文件'}</strong>
                </div>
                <dl className="doro-calendar-summary">
                  <div>
                    <dt>未来一周</dt>
                    <dd>{events.length} 条日程</dd>
                  </div>
                  {checkedAt && (
                    <div>
                      <dt>最近检查</dt>
                      <dd>{checkedAt}</dd>
                    </div>
                  )}
                </dl>
                {events.length > 0 ? (
                  <ol className="doro-calendar-events" aria-label="未来一周日程预览，最多三条">
                    {events.slice(0, 3).map((event, index) => (
                      <li key={`${event.start}-${event.end}-${index}`}>
                        <div>
                          <span className="doro-calendar-event-title">{event.title || '无标题日程'}</span>
                          <time
                            className="doro-calendar-event-time"
                            dateTime={
                              Number.isFinite(event.start) ? new Date(event.start).toISOString() : undefined
                            }
                          >
                            {formatEvent(event)}
                          </time>
                        </div>
                        <span className="doro-calendar-event-index" aria-hidden="true">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="doro-calendar-empty">未来一周没有日程。</p>
                )}
                {snapshot.warning && (
                  <p className="doro-calendar-warning" role="status">
                    {snapshot.warning}
                  </p>
                )}
              </>
            ) : (
              <div className="doro-calendar-disconnected">
                <strong>{snapshot ? '尚未连接日历' : '暂时无法读取日历'}</strong>
                <p>选择本机 .ics 文件，以只读方式提供日程。</p>
              </div>
            )}
            {failure && (
              <p className="doro-calendar-error" role="alert">
                {failure.message} 可重试，当前连接状态已保留。
              </p>
            )}
            <div className="doro-calendar-actions" aria-label="本机日历操作">
              {connected ? (
                <>
                  <button
                    type="button"
                    className="doro-calendar-primary"
                    disabled={busy}
                    onClick={() => void run('choose')}
                  >
                    <Icon name="file" size={16} />
                    {pending === 'choose' ? '正在更换…' : snapshot.warning ? '重新连接' : '更换文件'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => void run('read')}>
                    <Icon name="history" size={16} />
                    {pending === 'read' ? '正在刷新…' : '刷新'}
                  </button>
                  <button
                    type="button"
                    className="doro-calendar-disconnect"
                    disabled={busy}
                    onClick={() => void run('disconnect')}
                  >
                    {pending === 'disconnect' ? '正在断开…' : '断开'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="doro-calendar-primary"
                  disabled={busy}
                  onClick={() => void run('choose')}
                >
                  <Icon name="plus" size={16} />
                  {pending === 'choose'
                    ? '正在选择…'
                    : failure?.action === 'choose'
                      ? '重试连接'
                      : '连接 .ics 文件'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      <div className="doro-calendar-note">
        {connected ? (
          <>
            <p>
              <span className="doro-calendar-scope">今天起 7 天</span>
              查询时重新读取文件，日程标题和时间会交给当前模型。
            </p>
            <p>断开仅解除文件访问权限，不删除原文件，历史对话仍保留。</p>
          </>
        ) : (
          <p>
            <span className="doro-calendar-scope">今天起 7 天</span>
            仅连接选中的文件。查询时，日程标题和时间会交给当前模型。
          </p>
        )}
      </div>
    </section>
  );
}
