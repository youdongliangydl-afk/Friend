export type WatchCondition = { kind: 'attendeeCount'; operator: 'above' | 'atLeast'; threshold: number };
export type WatchProgress = { count: number; at: number };
export type WatchReplyDeadline = { quote: string; at?: number; uncertain?: 'date' | 'time'; scene?: 'work' | 'life' };
export const watchConditionSource = (kind: string) => ['files', 'lark', 'browser'].includes(kind);

const cnNumber = '[零一二两三四五六七八九十百千\\d]+';

function number(text: string) {
  if (/^\d+$/u.test(text)) return Number(text);
  if (!/^[零一二两三四五六七八九十百千]+$/u.test(text)) return NaN;
  const digits = '零一二三四五六七八九';
  let value = 0, digit = 0, lastUnit = 10_000;
  for (const ch of text.replaceAll('两', '二')) {
    const unit = ({ 十: 10, 百: 100, 千: 1000 } as Record<string, number>)[ch];
    if (unit) {
      if (unit >= lastUnit) return NaN;
      value += (digit || 1) * unit;
      digit = 0;
      lastUnit = unit;
    } else {
      if (digit || lastUnit === 10_000 && ch === '零' && text.length > 1) return NaN;
      digit = digits.indexOf(ch);
    }
  }
  return value + digit;
}

const thresholds = new RegExp(
  '(?<![不未没别])(超过|多于|大于|高于|达到|至少|不少于)\\s*(' + cnNumber + ')\\s*(?:名|位|(?:个\\s*)?人)(?![数民员])', 'gu');
const thresholdTail = new RegExp('(' + cnNumber + ')\\s*(?:人|位|名)\\s*(以上|起)\\s*(?=才|时|就|再|要|提醒)', 'gu');

export function watchCondition(text: string): WatchCondition | undefined {
  const normalized = text.normalize('NFKC');
  if (!/提醒|告诉我|通知我|叫我/u.test(normalized)) return;
  const picks = [
    ...Array.from(normalized.matchAll(thresholds), ([, op, raw]) =>
      ({ kind: 'attendeeCount', operator: /达到|至少|不少于/u.test(op) ? 'atLeast' : 'above', threshold: number(raw) })),
    ...Array.from(normalized.matchAll(thresholdTail), ([, raw]) =>
      ({ kind: 'attendeeCount', operator: 'atLeast', threshold: number(raw) })),
  ].filter(validWatchCondition);
  if (!picks.length || picks.some(p => firstCount(p) !== firstCount(picks[0]))) return;
  return picks[0];
}

export function validWatchCondition(value: unknown): value is WatchCondition {
  if (!value || typeof value !== 'object') return false;
  const { kind, operator, threshold } = value as Partial<WatchCondition>;
  return kind === 'attendeeCount' && (operator === 'above' || operator === 'atLeast') &&
    typeof threshold === 'number' && Number.isSafeInteger(threshold) &&
    threshold >= 0 && threshold + Number(operator === 'above') < Number.MAX_SAFE_INTEGER;
}

export const firstCount = (rule: WatchCondition) => rule.threshold + Number(rule.operator === 'above');

export function needsWatchCondition(text: string) {
  return /(?:报名|到场|参加|参会|人数|人多|[\d十百]人)/u.test(text) &&
    /(?:提醒|告诉我|通知我)/u.test(text) &&
    /(?:再|就|时|才|后|多了|多起来|够了|如果|要是|条件|达到|超过|少于|低于|不满)/u.test(text);
}

export function watchConditionAnswer(text: string) {
  const normalized = text.normalize('NFKC').trim();
  const exact = new RegExp('^(?:(?:到|达到|超过|至少)\\s*)?' +
    '(' + cnNumber + ')\\s*(?:个?人|名|位)[。！!]?$', 'u').exec(normalized);
  if (!exact) return watchCondition(normalized);
  const found: WatchCondition = { kind: 'attendeeCount', operator: normalized.startsWith('超过') ? 'above' : 'atLeast',
    threshold: number(exact[1]) };
  return validWatchCondition(found) ? found : undefined;
}

const countFacts = [
  new RegExp('(?:报名|已报|已确认参加|已登记)(?:的)?(?:人数|总数)?\\s*(?:[:：=]|为|有|达)?\\s*(?:累计|合计|共|达到|是)?\\s*(' + cnNumber + ')\\s*(?:名|位|(?:个\\s*)?人)(?![数民员])', 'gu'),
  new RegExp('(?<![\\d.零一二两三四五六七八九十百千])(' + cnNumber + ')\\s*(?:名|位|(?:个\\s*)?人)\\s*(?:已(?:经)?\\s*)?(?:报名|确认参加|登记)(?![表页])', 'gu'),
  new RegExp('(?:^|[：:\\s])(?:报名(?:人数)?|已报名人数)\\s*[:：=]\\s*(' + cnNumber + ')(?![\\d.])(?=\\s*(?:$|[,，。；;]|人(?![数民员])))', 'gu'),
];

export function countEvidence(text: string) {
  const verified = new Map<number, string>();
  for (const line of text.split(/[\n，,。；;！？!?]/u)) {
    // A forecast, old figure, or negated count cannot establish today's count.
    if (/预计|预估|上次|此前|原(?:来|有|先)|假设|假如|如果|若|最多|上限|还需|可能|约(?:有|为|莫)|尚未|未达|不(?:到|足|超)/u.test(line)) continue;
    const normalized = line.normalize('NFKC');
    for (const pattern of countFacts) {
      for (const [, raw] of normalized.matchAll(pattern)) {
        const count = number(raw);
        if (Number.isSafeInteger(count) && count >= 0 && count < Number.MAX_SAFE_INTEGER) {
          const quote = line.trim();
          if (quote.length <= 420) verified.set(count, quote);
        }
      }
    }
  }
  if (verified.size !== 1) return;
  const [[count, quote]] = verified;
  return { count, quote };
}

export function shortfallEvidence(text: string, count: number) {
  const room = /([A-Z0-9甲乙丙丁]+\s*厅)\s*(?:只有|仅有|原有|共有|有|可容纳)?\s*(\d{1,5})\s*(?:个\s*)?(?:座位|座)(?!位数)/giu;
  const shortage = Array.from(text.matchAll(room), ([quote, name, seats]) =>
    ({ quote, name, seats: Number(seats) })).filter(room => room.seats < count);
  if (shortage.length === 1) return shortage[0];
}

const day = '(?:今天|今日|明天|明日|后天|(?:(?:\\d{4})[年/-])?\\d{1,2}[月/-]\\d{1,2}[日号]?|(?:这|下|本)?(?:周|星期|礼拜)[一二三四五六日天])';
const dayFixed = new RegExp('^' + day + '$', 'u');
const hours = '[零一二两三四五六七八九十\\d]{1,3}';
const minutes = '[零一二两三四五六七八九十\\d]{1,3}';
const period = '(?:凌晨|早上|上午|中午|下午|傍晚|晚上)';
const clock = '(?:' + period + '\\s*)?(?:' + hours + '(?:[:：]\\d{2}|点(?:半|' + minutes + '分?)?)|' + period + ')';
const fullClock = new RegExp('^(?:(' + period + ')\\s*)?(' + hours + ')(?:[:：](\\d{2})|点(半|' + minutes + '分?)?)$', 'u');

function dateClock(rawDay: string, rawClock: string, baseline: number) {
  const match = rawClock.match(fullClock);
  if (!match && rawClock !== '中午') return;
  const [, marker, hourValue, colon, suffix] = match ?? [];
  let hour = hourValue ? number(hourValue) : 12;
  const minute = suffix === '半' ? 30 : number(colon || suffix?.replace('分', '') || '0');
  if (marker && (hour < 1 || hour > 12)) return;
  if (/下午|晚上|傍晚/u.test(marker ?? '') && hour < 12 || marker === '中午' && hour < 8) hour += 12;
  if (/凌晨|上午/u.test(marker ?? '') && hour === 12) hour = 0;
  if (!(hour >= 0 && hour < 24 && minute >= 0 && minute < 60)) return;
  const d = new Date(baseline);
  const relative = ['今天', '明天', '后天'].indexOf(rawDay.replace('今日', '今天').replace('明日', '明天'));
  if (relative >= 0) d.setDate(d.getDate() + relative);
  else {
    const absolute = /^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?$/u.exec(rawDay);
    if (absolute) {
      const [, year, month, dayOfMonth] = absolute;
      d.setFullYear(year ? +year : d.getFullYear(), +month - 1, +dayOfMonth);
      if (d.getMonth() !== +month - 1 || d.getDate() !== +dayOfMonth) return;
    } else {
      const weekday = /^(这|下|本)?(?:周|星期|礼拜)([一二三四五六日天])$/u.exec(rawDay);
      if (!weekday) return;
      const delta = '一二三四五六日'.indexOf(weekday[2].replace('天', '日')) - (d.getDay() + 6) % 7;
      d.setDate(d.getDate() + delta + (weekday[1] === '下' || !weekday[1] && delta < 0 ? 7 : 0));
    }
  }
  d.setHours(hour, minute, 0, 0);
  if (d.getHours() !== hour || d.getMinutes() !== minute || !Number.isFinite(+d)) return;
  return +d;
}

export function watchEnd(text: string, now: number) {
  const pattern = new RegExp('(?:跟进到|跟到|截至|直到|截止(?:到)?|到)\\s*(' + day + ')\\s*(' + clock + ')\\s*(?=[,，。！!;；]|$)', 'gu');
  const values = Array.from(text.normalize('NFKC').matchAll(pattern), ([, day, time]) => dateClock(day, time, now));
  if (values.length === 1 && values[0] !== undefined && values[0] > now) return values[0];
}

/** Parse the current sender's unquoted words against the message's date,
 * never the scan date. Multiple deadlines or date alternatives stay ambiguous. */
export function watchReplyDeadline(body: string, sentAt: number, scene?: WatchReplyDeadline['scene']): WatchReplyDeadline | undefined {
  const current = body.split(/^\s*(?:>|On .+ wrote:|[-—\s]*(?:original message|forwarded message|原始邮件|转发邮件|原邮件)|(?:from|发件人)\s*[:：])/imu, 1)[0];
  const expression = new RegExp('(?:(?:' + day + ')\\s*)?' + clock + '\\s*(?:之前|以前|前)', 'gu');
  const date = new RegExp('^(' + day + ')\\s*', 'u');
  const picks = new Map<string, WatchReplyDeadline>();
  for (const sentence of current.split(/[\n。；;！？!?]/u)) {
    if (!/答复|回复|回信|告知|确认|回应/u.test(sentence) || /取消|不用|不必|无需|可能|或者|二选一/u.test(sentence)) continue;
    // Preserve the sender's wording, including punctuation and spacing.
    for (const match of sentence.matchAll(expression)) {
      const quote = match[0].trim();
      const normalized = quote.normalize('NFKC').replace(/(?:之前|以前|前)$/u, '').trim();
      const explicit = normalized.match(date)?.[1];
      const prefix = sentence.slice(0, match.index);
      const alternative = /(?:或|至|[-~～])\s*$/u.test(prefix) || /时区|UTC|GMT|北京时间|当地时间|美国时间/iu.test(sentence);
      const time = normalized.replace(date, '');
      const spokenClock = fullClock.exec(time);
      const needsPeriod = spokenClock && !spokenClock[1] && !spokenClock[3] && number(spokenClock[2]) < 13;
      const at = !alternative && !needsPeriod && explicit && dayFixed.test(explicit) ? dateClock(explicit,time,sentAt) : undefined;
      const uncertain = at === undefined ? explicit ? 'time' as const : 'date' as const : undefined;
      picks.set(quote, { quote, ...(at !== undefined && { at }), ...(uncertain && { uncertain }), ...(scene && { scene }) });
    }
  }
  if (!picks.size) return;
  const [first] = picks.values();
  return picks.size === 1 ? first : { quote: first.quote, uncertain: 'time', ...(scene && { scene }) };
}

export const replyReminderLead = 30 * 60_000;
