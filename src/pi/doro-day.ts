import type { Task } from './shared';

type Group = 'attention' | 'active' | 'planned' | 'done';
interface DayRow {
  id: string;
  title: string;
  detail: string;
  time: string;
  group: Group;
  state: string;
}
export interface DoroDay {
  dateLabel: string;
  counts: Record<Group, number>;
  rows: DayRow[];
}
const order: Record<Group, number> = { attention: 0, active: 1, planned: 2, done: 3 };
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const weekday = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short' });
const shortDate = (date: Date) =>
  [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');

// One actionable row per assignment. A schedule is not evidence that a run succeeded.
// Revisions keep their original execution date, even when the manager reviews them tomorrow.
export function doroDay(tasks: Task[], now = Date.now()): DoroDay {
  const d = new Date(now);
  const today = shortDate(d);
  const counts: DoroDay['counts'] = { attention: 0, active: 0, planned: 0, done: 0 };
  const rows: (DayRow & { at: number })[] = [];
  for (const t of tasks) {
    if (t.status === 'cancelled') continue;
    const latest = t.runs[0];
    const runToday = latest && (latest.executionDate ?? shortDate(new Date(latest.at))) === today;
    const scheduled = !t.paused && t.next !== undefined && Number.isFinite(t.next);
    const due = scheduled && shortDate(new Date(t.next!)) === today;
    const add = (group: Group, state: string, at: number, detail = t.summary) => {
      counts[group]++;
      const when = shortDate(new Date(at)) === today ? clock.format(at) : weekday.format(at);
      const next = due && group !== 'planned' ? '下次 ' + clock.format(t.next!) : '';
      rows.push({
        id: t.id,
        title: t.title,
        group,
        state,
        at,
        time: when,
        detail: [next, detail?.trim().replace(/\s+/g, ' ').slice(0, 160)].filter(Boolean).join(' · '),
      });
    };
    if (t.needsVerification || t.reviewInterrupted || t.pending.length || t.status === 'waiting') {
      add(
        'attention',
        t.needsVerification ? '待核实' : t.reviewInterrupted ? '待复核' : '等你回复',
        t.updated,
      );
    } else if (t.status === 'running' || t.status === 'review') {
      add('active', t.status === 'review' ? '验收中' : '进行中', t.updated);
    } else if (t.paused || t.status === 'paused' || t.status === 'stopped') continue;
    else if (t.status === 'missed' || latest?.status === 'missed')
      add('attention', '已错过', latest?.at ?? t.updated);
    else if (t.status === 'failed' || latest?.status === 'failed')
      add('attention', '需补做', latest?.at ?? t.updated);
    else if (runToday && latest?.status === 'done') add('done', '已完成', latest.at, latest.summary);
    else if (due)
      add(t.next! < now ? 'attention' : 'planned', t.next! < now ? '待核实' : '已安排', t.next!, t.schedule);
  }
  rows.sort(
    (a, b) =>
      order[a.group] - order[b.group] ||
      (a.group === 'planned' ? a.at - b.at : b.at - a.at) ||
      a.id.localeCompare(b.id),
  );
  return { dateLabel: weekday.format(d), counts, rows: rows.map(({ at: _at, ...row }) => row) };
}
