import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CalendarState } from '../doro-calendar';
import type { DoroDay } from '../doro-day';
import './doro-today.css';

type Group = DoroDay['rows'][number]['group'];
type CalendarEvent = CalendarState['events'][number];
type AgendaItem = CalendarEvent & { key: string; title: string; time: string; state: string };

const groups: { key: Group; label: string }[] = [
  { key: 'attention', label: '需关注' },
  { key: 'active', label: '进行中' },
  { key: 'planned', label: '接下来' },
  { key: 'done', label: '已完成' },
];

const draftPrompt =
  '请根据今天的任务、交付结果、已连接的日历和接下来的安排，帮我整理一份简报。只读汇总，不要新建或修改任务。';
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const shortDay = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function sameLocalDay(a: number, b: number) {
  const left = new Date(a);
  const right = new Date(b);
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function agendaItems(events: CalendarEvent[], currentTime: number): AgendaItem[] {
  const dayStart = new Date(currentTime);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  const startOfToday = dayStart.getTime();
  const startOfTomorrow = dayEnd.getTime();

  return events
    .flatMap((event, index) => {
      if (Number.isNaN(new Date(event.start).getTime()) || Number.isNaN(new Date(event.end).getTime()))
        return [];
      // DTEND is exclusive: an event ending at local midnight belongs to the prior day.
      if (event.start >= startOfTomorrow || (event.start < startOfToday && event.end <= startOfToday))
        return [];

      const title = event.title.trim().replace(/\s+/g, ' ') || '无标题日程';
      let state = '';
      if (!event.allDay) {
        state = event.end <= currentTime ? '已结束' : event.start > currentTime ? '即将开始' : '进行中';
      }
      let time = '全天';
      if (!event.allDay) {
        const from = event.start < startOfToday ? '00:00' : clock.format(event.start);
        const to = sameLocalDay(event.end, currentTime)
          ? clock.format(event.end)
          : `${shortDay.format(event.end)} ${clock.format(event.end)}`;
        time = `${from}–${to}`;
      }
      return [
        {
          ...event,
          key: `${event.start}-${event.end}-${index}`,
          title,
          time,
          state,
        },
      ];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.title.localeCompare(b.title, 'zh-CN'));
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className="doro-today-chevron"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d={expanded ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'}
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DraftIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 2.75h5l4 4v6.5h-9v-10.5Z M8.25 3v4h4 M5.75 10h4.5" />
    </svg>
  );
}

export function DoroToday({
  day,
  ownerId,
  onOpen,
  onDraft,
}: {
  day: DoroDay;
  ownerId: string;
  onOpen: (id: string) => void;
  onDraft?: (text: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [filter, setFilter] = useState<Group | 'all'>('all');
  const [expanded, setExpanded] = useState(false);
  const [agendaExpanded, setAgendaExpanded] = useState(false);
  const [calendar, setCalendar] = useState<CalendarState | null>(null);
  const [calendarFailure, setCalendarFailure] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const contentId = useId();
  const mounted = useRef(false);
  const latestOwner = useRef(ownerId);
  const inFlight = useRef<{ ownerId: string; request: Promise<void> } | null>(null);
  latestOwner.current = ownerId;

  const readCalendar = useCallback((): Promise<void> => {
    const requestOwner = ownerId;
    const current = inFlight.current;
    if (current) {
      if (current.ownerId === requestOwner) return current.request;
      // Keep only one host read at a time; an owner change is queued behind it.
      return current.request.then(() => {
        if (mounted.current && latestOwner.current === requestOwner) return readCalendar();
      });
    }

    const request: Promise<void> = (async () => {
      try {
        // Yield so synchronous host errors use the same guarded completion path.
        const next = await Promise.resolve().then(() =>
          window.friendPi.doroCalendar({ ownerId: requestOwner, action: 'read' }),
        );
        if (mounted.current && latestOwner.current === requestOwner) {
          setCalendar(next);
          setCalendarFailure(false);
          setNow(Date.now());
        }
      } catch {
        if (mounted.current && latestOwner.current === requestOwner) setCalendarFailure(true);
      } finally {
        if (inFlight.current?.ownerId === requestOwner) inFlight.current = null;
      }
    })();
    inFlight.current = { ownerId: requestOwner, request };
    return request;
  }, [ownerId]);

  useEffect(() => {
    mounted.current = true;
    setCalendar(null);
    setCalendarFailure(false);
    setAgendaExpanded(false);
    setNow(Date.now());
    void readCalendar();
    return () => {
      mounted.current = false;
    };
  }, [ownerId, readCalendar]);

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void readCalendar();
    };
    const refresh = () => void readCalendar();
    window.addEventListener('focus', refreshWhenVisible);
    window.addEventListener('doro-calendar-changed', refresh);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    const timer = window.setInterval(refreshWhenVisible, 60_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshWhenVisible);
      window.removeEventListener('doro-calendar-changed', refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [readCalendar]);

  const selected = filter !== 'all' && !day.counts[filter] ? 'all' : filter;
  const filteredRows = selected === 'all' ? day.rows : day.rows.filter((row) => row.group === filter);
  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, 3);
  const hasMore = filteredRows.length > 3;
  const agenda = useMemo(() => agendaItems(calendar?.connected ? calendar.events : [], now), [calendar, now]);
  const visibleAgenda = agenda.length > 3 && agendaExpanded ? agenda : agenda.slice(0, 3);
  const calendarWarning = calendarFailure
    ? '日历暂时无法读取，请稍后重试。'
    : calendar?.connected
      ? calendar.warning
      : undefined;
  const showAgenda = agenda.length > 0 || Boolean(calendarWarning);

  if (day.rows.length === 0 && !showAgenda) {
    return (
      <section className="doro-today doro-today-empty" aria-label="Doro 今日安排">
        <h2>今天</h2>
        <time>{day.dateLabel}</time>
        <span className="doro-today-empty-status">暂无安排</span>
        <button
          type="button"
          className="doro-today-draft"
          disabled={!onDraft}
          onClick={() => onDraft?.(draftPrompt)}
        >
          <DraftIcon />
          整理简报
        </button>
      </section>
    );
  }

  return (
    <section className="doro-today" aria-label="Doro 今日安排">
      <header className="doro-today-header">
        <h2>今天</h2>
        <time>{day.dateLabel}</time>
        <button
          type="button"
          className="doro-today-collapse"
          aria-expanded={!collapsed}
          aria-controls={contentId}
          aria-label={collapsed ? '展开今日安排' : '收起今日安排'}
          onClick={() => setCollapsed((value) => !value)}
        >
          <span>{collapsed ? '展开' : '收起'}</span>
          <Chevron expanded={!collapsed} />
        </button>
      </header>

      <div id={contentId} className="doro-today-content" hidden={collapsed}>
        {day.rows.length > 0 && (
          <>
            <div className="doro-today-summary" role="group" aria-label="按状态筛选今日安排">
              <button
                type="button"
                className="doro-today-filter doro-today-filter-all"
                aria-pressed={selected === 'all'}
                onClick={() => {
                  setFilter('all');
                  setExpanded(false);
                }}
              >
                全部
              </button>
              {groups.map(
                (group) =>
                  day.counts[group.key] > 0 && (
                    <button
                      type="button"
                      key={group.key}
                      className={`doro-today-filter doro-today-filter-${group.key}`}
                      aria-pressed={selected === group.key}
                      aria-label={`${group.label} ${day.counts[group.key]} 项`}
                      onClick={() => {
                        setFilter(group.key);
                        setExpanded(false);
                      }}
                    >
                      <span className="doro-today-dot" aria-hidden="true" />
                      <span>{group.label}</span>
                      <span className="doro-today-count">{day.counts[group.key]}</span>
                    </button>
                  ),
              )}
            </div>

            <div className="doro-today-timeline" id={`${contentId}-timeline`}>
              {visibleRows.map((row) => (
                <button
                  type="button"
                  className={`doro-today-row doro-today-row-${row.group}`}
                  key={row.id}
                  onClick={() => onOpen(row.id)}
                  aria-label={`${row.title}，${row.time}，${row.state}`}
                >
                  <time>{row.time}</time>
                  <span className="doro-today-dot" aria-hidden="true" />
                  <span className="doro-today-row-copy">
                    <span className="doro-today-row-main">
                      <strong>{row.title}</strong>
                      <span className="doro-today-row-state">{row.state}</span>
                    </span>
                    {row.detail && <span className="doro-today-row-detail">{row.detail}</span>}
                  </span>
                </button>
              ))}
              {filteredRows.length === 0 && <p className="doro-today-filter-empty">此类别暂无事项</p>}
            </div>
          </>
        )}

        {showAgenda && (
          <section className="doro-today-agenda" data-testid="doro-agenda" aria-label="今日日历日程">
            <h3>日历 · {agenda.length}</h3>
            {agenda.length > 0 && (
              <>
                <ol className="doro-today-agenda-list" id={`${contentId}-agenda`}>
                  {visibleAgenda.map((event) => (
                    <li
                      className={`doro-today-agenda-item${event.state === '进行中' ? ' is-active' : ''}${event.state === '已结束' ? ' is-ended' : ''}`}
                      key={event.key}
                      title={event.title}
                    >
                      <time dateTime={new Date(event.start).toISOString()}>{event.time}</time>
                      <span className="doro-today-dot" aria-hidden="true" />
                      <span className="doro-today-agenda-copy">
                        <strong title={event.title}>{event.title}</strong>
                        {event.state && <span className="doro-today-agenda-state">{event.state}</span>}
                      </span>
                    </li>
                  ))}
                </ol>
                {agenda.length > 3 && (
                  <button
                    type="button"
                    className="doro-today-more doro-today-agenda-more"
                    aria-expanded={agendaExpanded}
                    aria-controls={`${contentId}-agenda`}
                    onClick={() => setAgendaExpanded((value) => !value)}
                  >
                    {agendaExpanded ? '收起' : `更多 ${agenda.length - 3} 项`}
                    <Chevron expanded={agendaExpanded} />
                  </button>
                )}
              </>
            )}
            {calendarWarning && (
              <p className="doro-today-agenda-warning" role="status">
                {calendarWarning}
              </p>
            )}
          </section>
        )}

        <footer className="doro-today-footer">
          {hasMore ? (
            <button
              type="button"
              className="doro-today-more"
              aria-expanded={expanded}
              aria-controls={`${contentId}-timeline`}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? '收起' : `更多 ${filteredRows.length - 3} 项`}
              <Chevron expanded={expanded} />
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="doro-today-draft"
            disabled={!onDraft}
            onClick={() => onDraft?.(draftPrompt)}
          >
            <DraftIcon />
            整理简报
          </button>
        </footer>
      </div>
    </section>
  );
}
