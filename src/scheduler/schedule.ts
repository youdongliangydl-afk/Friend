/** 结构化定时计划的校验、描述与下一次触发时间。 */

export type ScheduleKind = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'once';

export interface TaskSchedule {
  kind: ScheduleKind;
  time?: string;        // HH:MM（daily / weekdays / weekly）
  weekday?: number;     // 0=周日 … 6=周六（weekly）
  everyMinutes?: number;
  at?: number;          // epoch ms（once）
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
export const MAX_TASK_HISTORY = 20;

export function validSchedule(value: unknown): value is TaskSchedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const schedule = value as Record<string, unknown>;
  const kind = schedule.kind;
  if (kind === 'daily' || kind === 'weekdays') return typeof schedule.time === 'string' && TIME.test(schedule.time);
  if (kind === 'weekly') return typeof schedule.time === 'string' && TIME.test(schedule.time) && Number.isSafeInteger(schedule.weekday) && (schedule.weekday as number) >= 0 && (schedule.weekday as number) <= 6;
  if (kind === 'interval') return Number.isSafeInteger(schedule.everyMinutes) && (schedule.everyMinutes as number) >= MIN_INTERVAL_MINUTES && (schedule.everyMinutes as number) <= MAX_INTERVAL_MINUTES;
  if (kind === 'once') return typeof schedule.at === 'number' && Number.isSafeInteger(schedule.at) && schedule.at > 0;
  return false;
}

function atTime(day: Date, hours: number, minutes: number): Date {
  const next = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0);
  return next;
}

/** 计算严格晚于 from 的下一次触发时间；once 已过期返回 undefined。 */
export function nextRunAt(schedule: TaskSchedule, from: number): number | undefined {
  if (schedule.kind === 'interval') return from + (schedule.everyMinutes ?? MIN_INTERVAL_MINUTES) * 60_000;
  if (schedule.kind === 'once') return schedule.at !== undefined && schedule.at > from ? schedule.at : undefined;
  const [hours, minutes] = (schedule.time ?? '09:00').split(':').map(Number);
  const start = new Date(from);
  for (let offset = 0; offset < 9; offset++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (schedule.kind === 'weekdays') {
      const weekday = day.getDay();
      if (weekday === 0 || weekday === 6) continue;
    } else if (schedule.kind === 'weekly' && day.getDay() !== (schedule.weekday ?? 1)) continue;
    const candidate = atTime(day, hours, minutes);
    if (candidate.getTime() > from) return candidate.getTime();
  }
  return undefined;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function describeSchedule(schedule: TaskSchedule): string {
  if (schedule.kind === 'daily') return '每天 ' + (schedule.time ?? '09:00');
  if (schedule.kind === 'weekdays') return '每个工作日 ' + (schedule.time ?? '09:00');
  if (schedule.kind === 'weekly') return '每' + WEEKDAYS[schedule.weekday ?? 1] + ' ' + (schedule.time ?? '09:00');
  if (schedule.kind === 'interval') return '每 ' + (schedule.everyMinutes ?? MIN_INTERVAL_MINUTES) + ' 分钟';
  if (schedule.kind === 'once' && schedule.at) {
    const date = new Date(schedule.at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return '仅一次 · ' + (date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }
  return '未设置';
}
