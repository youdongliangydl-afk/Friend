import { sourceLabels, type CompanionPrefs, type DataClass, type SourceSample } from './companion-contract';
import { compact, digest, omitted, type Opportunity } from './companion-opportunities';

type Scene = NonNullable<SourceSample['scene']>;
export type ConflictOpportunity = Opportunity & {
  /** Use this text for alerts. Check every scene against the current notification preferences. */
  notice: { title: string; text: string; scenes: Scene[]; slots?: Times[]; suggestion?: Times };
};

const minute = 60_000;
const day = 24 * 60 * minute;
const urgentWindow = 45 * minute;
const maxTimedEvent = 12 * 60 * minute;

type Times = { start: number; end: number };
type CalendarTime = Times & { sample: SourceSample };
type StatedTime = Times & { deadline: boolean; name: string };
type Part = { date?: [number, number, number]; hour: number; minute: number; zone?: string };

const fullDate = '(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{4}年\\d{1,2}月\\d{1,2}日)';
const stamp = new RegExp(
  '^(' + fullDate + '[T\\s]+)?(\\d{1,2}):(\\d{2})(?:\\s*(Z|(?:UTC|GMT)?[+-]\\d{2}:?\\d{2}|北京时间|UTC|GMT))?$',
  'iu',
);
const localRange = new RegExp('^(' + fullDate + ' +\\d{1,2}:\\d{2})-(\\d{1,2}:\\d{2}(?:\\s.*)?)$', 'u');
const absoluteDate = new RegExp(fullDate, 'u');
const timingCue = /会议|日程|评审|复盘|同步|安排|面试|预约|活动|聚餐|行程|交付|提交|截止|\b(?:meeting|appointment|review|schedule|deadline|due)\b/iu;
const deadlineCue = /截止|\b(?:deadline|due(?:\s+date)?)\b/iu;
const unreliable = /取消|作废|撤回|已改期待定|原定|暂定|待定|未确认|待确认|候选|假如|例如|如果|或改|或是|\b(?:cancell?ed|cancellation|tentative|proposed|example|either)\b|[?？]/iu;
const canceledOrTentative = /取消|作废|暂定|待定|未确认|待确认|\b(?:cancell?ed|cancellation|tentative)\b/iu;
const quoteBoundary = /^\s*(?:On .+ wrote:|[-—\s]*(?:(?:original|forwarded) message|原始邮件|转发邮件|原邮件)[-—\s]*[:：]?|(?:from|发件人)\s*[:：])/iu;
const timedRange = /\s+(?:-|to)\s+|\s*(?:[–—~～]|至|到)\s*/iu;

function calendarTime(sample: SourceSample, now: number): CalendarTime | undefined {
  const { at: start, validUntil: end } = sample;
  if (!Number.isSafeInteger(start) || end === undefined || !Number.isSafeInteger(end) ||
    end <= start || end <= now || end - start > maxTimedEvent ||
    sample.text.startsWith('全天事项。') || canceledOrTentative.test(sample.title)) return;
  return { sample, start, end };
}

function timePart(value: string): Part | undefined {
  const match = stamp.exec(value.trim());
  if (!match) return;
  const hour = Number(match[2]), min = Number(match[3]);
  if (hour > 23 || min > 59) return;
  const date = match[1]?.match(/\d+/g)?.map(Number);
  if (date && (date[0] < 2000 || date[1] < 1 || date[1] > 12 || date[2] < 1 || date[2] > 31)) return;
  return { date: date as Part['date'], hour, minute: min, zone: match[4] };
}

function localClock(date: [number, number, number], hour: number, min: number): number | undefined {
  const [year, month, dayOfMonth] = date;
  const local = new Date(year, month - 1, dayOfMonth, hour, min);
  const matches = (other: Date) => other.getFullYear() === year && other.getMonth() === month - 1 &&
    other.getDate() === dayOfMonth && other.getHours() === hour && other.getMinutes() === min;
  if (!matches(local)) return;
  const at = local.getTime();
  const shift = (new Date(at + day).getTimezoneOffset() - new Date(at - day).getTimezoneOffset()) * minute;
  // A local fall-back clock time can name two instants. Require an explicit offset in that case.
  if (shift > 0 && (matches(new Date(at + shift)) || matches(new Date(at - shift)))) return;
  return at;
}

function instant(part: Part, date = part.date, zone = part.zone): number | undefined {
  if (!date) return;
  if (!zone) return localClock(date, part.hour, part.minute);
  const wall = Date.UTC(date[0], date[1] - 1, date[2], part.hour, part.minute);
  if (new Date(wall).getUTCDate() !== date[2]) return;
  if (zone === '北京时间') return wall - 8 * 60 * minute;
  if (/^(?:Z|UTC|GMT)$/iu.test(zone)) return wall;
  const signed = zone.replace(/^(?:UTC|GMT)/iu, '');
  const offset = signed.slice(1).replace(':', '');
  const hours = Number(offset.slice(0, 2)), mins = Number(offset.slice(2));
  if (hours > 14 || mins > 59 || (hours === 14 && mins !== 0)) return;
  return wall - (signed[0] === '+' ? 1 : -1) * (hours * 60 + mins) * minute;
}

function heading(value: string) {
  return compact(value).replace(/^(?:(?:re|fw|fwd)\s*:\s*|关于\s*)+/iu, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function readableName(prefix: string, title: string, kind: SourceSample['kind']) {
  const name = heading(prefix.replace(/(?:时间|日期|安排|time)\s*$/iu, ''));
  if (name && !/^(?:时间|日期|安排|日程|会议|活动|截止|deadline|meeting|schedule)$/iu.test(name)) return name;
  return kind === 'mail' ? heading(title.replace(/(?:时间|日期)\s*$/u, '')) : '';
}

function statedLine(line: string, sample: SourceSample): StatedTime | undefined {
  const dateAt = line.search(absoluteDate);
  if (dateAt < 0) return;
  const prefix = line.slice(0, dateAt).trim();
  const cue = prefix || (sample.kind === 'mail' ? sample.title : '');
  if (cue.length > 100 || !timingCue.test(cue) || unreliable.test(cue)) return;
  const endOfLine = line.slice(dateAt).trim().replace(/[。.]$/u, '').trim();
  const short = deadlineCue.test(cue) ? null : localRange.exec(endOfLine);
  const parts = short ? [short[1], short[2]] : endOfLine.split(timedRange);
  if (parts.length > 2) return;
  const first = timePart(parts[0]);
  if (!first?.date) return;
  const name = readableName(prefix, sample.title, sample.kind);
  if (parts.length === 1) {
    if (!deadlineCue.test(cue)) return;
    const at = instant(first);
    return at === undefined ? undefined : { start: at, end: at, deadline: true, name };
  }
  const second = timePart(parts[1]);
  if (!second) return;
  const start = instant(first, first.date, first.zone ?? second.zone);
  const end = instant(second, second.date ?? first.date, second.zone ?? first.zone);
  if (start === undefined || end === undefined || end <= start || end - start > maxTimedEvent) return;
  return { start, end, deadline: false, name };
}

function statedTime(sample: SourceSample, now: number): StatedTime | undefined {
  if (!Number.isSafeInteger(sample.at) || sample.at > now || sample.at < now - 3 * day ||
      unreliable.test(sample.title)) return;
  const lines = sample.text.slice(0, 8_000).normalize('NFKC').split(/\r?\n/u);
  const choices = new Map<string, StatedTime>();
  let inCode = false;
  for (const raw of lines.slice(0, 32)) {
    const line = raw.trim();
    if (quoteBoundary.test(line)) break;
    if (/^(?:```|~~~)/u.test(line)) { inCode = !inCode; continue; }
    if (inCode || line.startsWith('>') || line.startsWith('发件人 ·') || line.length > 360) continue;
    if (unreliable.test(line) && (timingCue.test(line) || absoluteDate.test(line))) return;
    // Chat samples prefix each message with the sender display name.
    const text = sample.kind === 'lark' ? line.replace(/^[^·\n]{1,80}\s·\s/u, '') : line;
    const stated = statedLine(text, sample);
    if (stated) choices.set(stated.start + '/' + stated.end + '/' + stated.deadline, stated);
  }
  if (choices.size !== 1) return;
  return choices.values().next().value;
}

function uniqueSamples(samples: readonly SourceSample[], prefs: CompanionPrefs, now: number) {
  const duplicate = new Set<string>(), eligible: SourceSample[] = [];
  for (const sample of samples) {
    const grant = prefs.grants[sample.kind];
    if (!sample.key || !grant?.enabled || !grant.watch || (sample.validUntil !== undefined && sample.validUntil <= now) ||
      omitted(prefs, sample.title + ' ' + sample.text)) continue;
    const id = sample.kind + '/' + sample.key;
    if (duplicate.has(id)) continue;
    duplicate.add(id);
    eligible.push(sample);
  }
  return eligible;
}

function scenesFor(materials: readonly SourceSample[]): Scene[] {
  if (materials.some(sample => !sample.scene)) return ['life', 'work'];
  return [...new Set(materials.flatMap(sample => sample.scene ? [sample.scene] : []))].sort();
}

function clock(at: number) {
  return new Date(at).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, ' UTC');
}

function windowText({ start, end }: Times) {
  return start === end ? clock(start) : clock(start) + ' 至 ' + clock(end);
}

function calendarFacts(sample: SourceSample, time: Times, deadline = false): SourceSample {
  return {
    kind: sample.kind, key: sample.key, at: sample.at, scene: sample.scene, categories: sample.categories,
    title: sourceLabels[sample.kind] + (deadline ? ' · 截止时间' : ' · 安排时间'), text: windowText(time),
  };
}

/** Return only a confirmed busy interval or a single unambiguous time stated in the source. */
export function materialTime(sample: SourceSample, now: number): SourceSample | undefined {
  if (sample.kind === 'calendar') {
    const time = calendarTime(sample, now);
    return time ? calendarFacts(sample, time) : undefined;
  }
  const time = statedTime(sample, now);
  if (time && time.end > now) return calendarFacts(sample, time, time.deadline);
}

function duration(ms: number) {
  if (ms % minute === 0) return ms / minute + ' 分钟';
  if (ms < minute) return Math.ceil(ms / 1000) + ' 秒';
  const minutes = Math.floor(ms / minute), seconds = Math.ceil((ms % minute) / 1000);
  return seconds === 60 ? minutes + 1 + ' 分钟' : minutes + ' 分 ' + seconds + ' 秒';
}

function opportunity(
  key: string, fingerprint: string, samples: SourceSample[], priority: 'important' | 'urgent', validUntil: number,
  title: string, text: string, score: number, slots?: Times[], suggestion?: Times,
): ConflictOpportunity {
  const scenes = scenesFor(samples);
  return {
    key, fingerprint, kind: 'calendar', label: title, materials: samples, categories: [
      ...new Set<DataClass>(samples.flatMap(sample => sample.categories ?? ['apps'])),
    ], priority, validUntil, score, scene: scenes.length === 1 ? scenes[0] : undefined,
    notice: { title, text, scenes, ...(slots && { slots }), ...(suggestion && { suggestion }) },
    task: title + '。' + text + '整理给用户核对的时间依据和可行安排。'
      + '只依据给出的时段，区分日历记录和消息中的时间。对外协调只可表述时段已有安排，请勿披露另一项安排的内容、修改日历或外发。',
  };
}

function timeOrder(a: CalendarTime, b: CalendarTime) {
  return a.start - b.start || a.end - b.end || a.sample.key.localeCompare(b.sample.key);
}

// Candidate only, never a booking. Stay on the same local day and within each
// calendar's observed range (the Mac adapter returns at most 12 rows per calendar).
function suggestHalfHour(after: number, samples: SourceSample[], eligible: SourceSample[], now: number): Times | undefined {
  const calendars = samples.filter(sample => sample.kind === 'calendar');
  const horizon = new Date(after);
  horizon.setHours(24, 0, 0, 0);
  let limit = horizon.getTime();
  for (const scene of new Set(calendars.map(sample => sample.scene))) {
    const rows = calendars.filter(sample => sample.scene === scene);
    if (rows.length >= 12) limit = Math.min(limit, Math.max(...rows.map(row => row.at)));
  }
  const next = new Date(after);
  next.setMinutes(next.getMinutes() < 30 ? 0 : 30, 0, 0);
  const length = 30 * minute;
  for (let start = next.getTime(); start + length <= limit; start += length) {
    if (start < after) continue;
    const end = start + length;
    if (new Date(start).getTimezoneOffset() !== new Date(end).getTimezoneOffset()) continue;
    let busy = false;
    for (const row of calendars) {
      if (row.at >= end || (row.validUntil !== undefined && row.validUntil <= start)) continue;
      // Never assume excluded, all-day, tentative or malformed records are free.
      if (!eligible.includes(row) || !calendarTime(row, now)) return;
      busy = true;
    }
    if (!busy) return { start, end };
  }
}

function confirmedConflicts(calendar: CalendarTime[], now: number) {
  const found: { first: CalendarTime; second: CalendarTime; start: number; end: number }[] = [];
  for (let i = 0; i < calendar.length; i++) {
    const first = calendar[i];
    for (const second of calendar.slice(i + 1)) {
      if (second.start >= first.end || second.start > now + day) break;
      const end = Math.min(first.end, second.end);
      if (end > now) found.push({ first, second, start: second.start, end });
    }
  }
  return found.sort((a, b) => a.start - b.start || b.end - a.end);
}

function statedOverlap(calendar: CalendarTime[], candidates: SourceSample[], occupied: Set<string>, now: number) {
  const found: { event: CalendarTime; sample: SourceSample; stated: StatedTime; start: number; end: number }[] = [];
  for (const sample of candidates) {
    if (sample.kind !== 'lark' && sample.kind !== 'mail') continue;
    const stated = statedTime(sample, now);
    if (!stated) continue;
    for (const event of calendar) {
      if (occupied.has(event.sample.key)) continue;
      const name = heading(event.sample.title);
      if (!stated.deadline && stated.start === event.start && stated.end === event.end &&
        (!stated.name || name.includes(stated.name) || (name.length >= 2 && stated.name.includes(name)))) continue;
      const start = Math.max(stated.start, event.start);
      const end = stated.deadline ? stated.start : Math.min(stated.end, event.end);
      if (end <= now || start > now + day ||
        (stated.deadline ? stated.start < event.start || stated.start >= event.end : end <= start)) continue;
      found.push({ event, sample, stated, start, end });
    }
  }
  return found.sort((a, b) => a.start - b.start || b.end - a.end || a.sample.key.localeCompare(b.sample.key))[0];
}

/** Detect short-horizon collisions from authorized sources without trusting text as execution or alert policy. */
export function conflictOpportunities(samples: SourceSample[], prefs: CompanionPrefs, now: number): ConflictOpportunity[] {
  if (!prefs.proactive || !Number.isSafeInteger(now)) return [];
  const eligible = uniqueSamples(samples, prefs, now);
  const copies = new Set<string>();
  const calendar = eligible.filter(sample => sample.kind === 'calendar')
    .flatMap(sample => {
      const time = calendarTime(sample, now);
      if (!time) return [];
      const id = digest(time.start, time.end, heading(sample.title));
      if (copies.has(id)) return [];
      copies.add(id);
      return [time];
    }).sort(timeOrder);
  const choices: ConflictOpportunity[] = [];
  const occupied = new Set<string>();
  for (const { first, second, start, end } of confirmedConflicts(calendar, now)) {
    if (choices.length >= 2) break;
    if (occupied.has(first.sample.key) || occupied.has(second.sample.key)) continue;
    occupied.add(first.sample.key);
    occupied.add(second.sample.key);
    const pair = [first.sample.key, second.sample.key].sort();
    const key = 'calendar-conflict:' + digest(pair);
    const priority = start <= now + urgentWindow ? 'urgent' : 'important';
    choices.push(opportunity(
      key, digest(key, first.start, first.end, second.start, second.end),
      [calendarFacts(first.sample, first), calendarFacts(second.sample, second)], priority, end,
      '有两项日历安排重叠',
      '重叠 ' + duration(end - start) + '，从 ' + clock(start) + ' 开始。请核对两项安排的参加要求，再决定是否协调。',
      priority === 'urgent' ? 135 : 96,
      [{start:first.start,end:first.end},{start:second.start,end:second.end}],
      suggestHalfHour(Math.max(first.end, second.end), samples, eligible, now),
    ));
  }

  const deadline = calendar.find(({ sample, start }) =>
    start > now && start <= now + day && !occupied.has(sample.key) &&
    /(?:^截止[时间日期：:\s·]|截止(?:时间|日期)?$|\bdeadline\b)/iu.test(sample.title.trim())
  );
  if (deadline) {
    const { sample, start } = deadline;
    occupied.add(sample.key);
    const key = 'calendar-deadline:' + digest(sample.key);
    const priority = start <= now + urgentWindow ? 'urgent' : 'important';
    choices.push(opportunity(
      key, digest(key, start), [calendarFacts(sample, { start, end: start }, true)], priority, start,
      '日历中记录的截止时间临近',
      '截止时间为 ' + clock(start) + '。请核对须提交或确认的内容和当前状态。',
      priority === 'urgent' ? 126 : 88,
    ));
  }

  const tentative = statedOverlap(calendar, eligible, occupied, now);
  if (tentative) {
    const { event, sample, stated, start, end } = tentative;
    // One reminder per verified calendar slot, even if untrusted messages vary their wording or times.
    const key = 'possible-calendar-conflict:' + digest(event.sample.key);
    choices.push(opportunity(
      key, digest(key, event.start, event.end), [calendarFacts(event.sample, event), calendarFacts(sample, stated, stated.deadline)],
      'important', end, stated.deadline ? '一项截止时间可能与日历安排重合' : '消息中的时间可能与日历安排重叠',
      (stated.deadline ? clock(start) + ' 处于已有日历安排时段内。' :
        '消息所述时段与已有日历安排重叠 ' + duration(end - start) + '。') +
        '请先确认发来的时间是否有效。',
      78, [{start:event.start,end:event.end},{start:stated.start,end:stated.end}],
    ));
  }
  return choices.sort((a, b) => b.score - a.score || (a.validUntil ?? now) - (b.validUntil ?? now));
}

/** Work alone may carry the adapter's receipt-backed build signal. Text cannot set priority. */
export function classifySamples(samples: SourceSample[], now: number): SourceSample[] {
  return samples.map(sample => {
    if (!sample.priority) return sample;
    const { priority, ...rest } = sample;
    const until = sample.validUntil;
    if (sample.kind === 'work' && priority === 'important' && sample.scene === 'work' &&
      Number.isSafeInteger(sample.at) && sample.at <= now && sample.at > now - day &&
      typeof until === 'number' && Number.isSafeInteger(until) && until > now) return sample;
    return rest;
  });
}
