import ICAL from 'ical.js';
import { parentPort, workerData } from 'node:worker_threads';

type Time = InstanceType<typeof ICAL.Time>;
type Event = InstanceType<typeof ICAL.Event>;
const zoneFormat = new Map<string, Intl.DateTimeFormat>();
// ICAL resolves embedded VTIMEZONE definitions. Handle bare IANA TZID values too.
function epoch(t: Time, zone?: string) {
  if (t.isDate || !zone || t.zone.tzid !== 'floating') return t.toJSDate().getTime();
  if (!zoneFormat.has(zone))
    zoneFormat.set(
      zone,
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      }),
    );
  const desired = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  let guess = desired;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(
      zoneFormat
        .get(zone)!
        .formatToParts(new Date(guess))
        .map((v) => [v.type, Number(v.value)]),
    );
    const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (desired === local) return guess;
    guess += desired - local;
  }
  throw Error('invalid time');
}

function parse(source: string, now: number) {
  const cal = new ICAL.Component(ICAL.parse(source));
  if (cal.name !== 'vcalendar') throw Error();
  const components = cal.getAllSubcomponents('vevent');
  if (components.length > 4000) throw Error();
  const startDay = new Date(now);
  startDay.setHours(0, 0, 0, 0);
  const from = +startDay;
  const until = startDay.setDate(startDay.getDate() + 7);
  const result: { title: string; start: number; end: number; allDay: boolean }[] = [];
  const masters = new Map<string, Event>();
  const exceptions: Event[] = [];
  let partial = false;
  for (const c of components) {
    const ev = new ICAL.Event(c, { exceptions: [] });
    if (ev.isRecurrenceException()) exceptions.push(ev);
    else masters.set(ev.uid || String(masters.size), ev);
  }
  for (const exception of exceptions) {
    const series = masters.get(exception.uid);
    if (series) series.relateException(exception);
    else if (exception.component.getFirstPropertyValue('status') !== 'CANCELLED') partial = true;
  }
  function tz(ev: Event, key: string) {
    const id = ev.component.getFirstProperty(key)?.getParameter('tzid');
    return typeof id === 'string' ? id : undefined;
  }
  function add(item: Event, startTime: Time, endTime: Time) {
    if (item.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    const zone = tz(item, 'dtstart');
    const start = epoch(startTime, zone);
    const end = epoch(endTime, tz(item, 'dtend') ?? zone);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      partial = true;
      return;
    }
    if (start >= until || (start < from && end <= from)) return;
    const title = (item.summary || '未命名日程')
      .replace(/[\u0000-\u001F\u007f]/g, ' ')
      .trim()
      .slice(0, 140);
    result.push({ title, start, end, allDay: startTime.isDate });
  }
  let budget = 30000;
  for (const ev of masters.values()) {
    if (ev.component.getFirstPropertyValue('status') === 'CANCELLED') continue;
    try {
      if (!ev.isRecurring()) {
        add(ev, ev.startDate, ev.endDate);
        continue;
      }
      const iter = ev.iterator();
      const zone = tz(ev, 'dtstart');
      while (true) {
        if (--budget < 0) {
          partial = true;
          break;
        }
        const next = iter.next();
        if (!next || epoch(next, zone) >= until) break;
        const occ = ev.getOccurrenceDetails(next);
        if (occ.item !== ev) continue; // moved exceptions are handled by their actual start below
        add(ev, occ.startDate, occ.endDate);
      }
    } catch {
      partial = true;
    }
  }
  for (const item of exceptions) {
    if (!masters.has(item.uid) || item.component.getFirstPropertyValue('status') === 'CANCELLED') continue;
    try {
      add(item, item.startDate, item.endDate);
    } catch {
      partial = true;
    }
  }
  result.sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    events: result.slice(0, 100),
    warning: partial || result.length > 100 ? '部分日程未能展开或超过 100 项，请核对原日历。' : undefined,
  };
}

try {
  parentPort!.postMessage(parse(workerData.source, workerData.now));
} catch {
  parentPort!.postMessage(null);
}
