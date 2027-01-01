const replyWatchPrefix = 'reply-watch-';
const replyInquiryPrefix = 'meeting:reply-';
const weekdays = '日一二三四五六';
const datePattern = /(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})(?:日|号)?|([本这下]?)(?:周|星期|礼拜)([一二三四五六日天])|(今天|明天|后天)/u;
const clockPattern = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/gu;
const conditional = /(?:如果|假如|假设|是否|比如|例如|怎么|如何|(?:别|不要|不用|不必|无需).{0,7}(?:盯|跟进|等|关注))|[?？「」『』“”]/u;

export const replyWatchAnchor = (id: string) => replyWatchPrefix + id;
export const isReplyWatchAnchor = (anchor: string) => anchor.startsWith(replyWatchPrefix);
export const replyInquiryAnchor = (id: string) => replyInquiryPrefix + id;
export const isReplyInquiryAnchor = (anchor: string) => anchor.startsWith(replyInquiryPrefix);

export function replyDelegation(text: string) {
  const input = text.normalize('NFKC').trim();
  if (input.length > 180 || conditional.test(input)) return;
  const parts = /^(?:麻烦(?:你)?|帮我|替我|请(?:帮我|你)?)\s*(?:继续)?\s*(?:盯(?:着|一下)?|等(?:待|一下)?|跟进(?:一下)?|留意(?:一下)?|关注(?:一下)?)\s*(.{1,42}?)(?:的)?(?:回复|回信|回音|答复)(?=$|[\s，,。；;！!]|到|截|等到|直到)/u.exec(input);
  if (!parts) return;
  const reference = parts[1].trim().replace(/的$/u, '');
  if (!reference || /[、，,。；;\n和与或者]/u.test(reference)) return;
  const ending = input.slice(parts[0].length).trim().replace(/^[，,。；;\s]+/u, '');
  if (ending && !/^(?:只|跟进|等|等到|截至|截止|到|看至|直到|对方|有回复|收到|没有|没回)/u.test(ending)) return;
  return { reference, ending };
}
export const isReplyWatchDelegation = (text: string) => !!replyDelegation(text);

const pad = (n: number) => String(n).padStart(2, '0');
export function localDate(at: number) {
  const d = new Date(at);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function dateOf(text: string, at: number) {
  const match = datePattern.exec(text);
  if (!match) return;
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  if (match[2]) {
    const month = Number(match[2]), day = Number(match[3]);
    const current = new Date(at);
    const nextYear = current.getMonth() >= 10 && month <= 2;
    d.setFullYear(match[1] ? Number(match[1]) : current.getFullYear() + Number(nextYear), month - 1, day);
    if (d.getMonth() !== month - 1 || d.getDate() !== day) return;
  } else if (match[5]) {
    const weekday = weekdays.indexOf(match[5] === '天' ? '日' : match[5]) || 7;
    const current = d.getDay() || 7;
    const delta = weekday - current;
    d.setDate(d.getDate() + delta + (match[4] === '下' || (!match[4] && delta < 0) ? 7 : 0));
  } else {
    d.setDate(d.getDate() + ['今天', '明天', '后天'].indexOf(match[6]));
  }
  return { date: d, label: match[0] };
}

const cnDigits = '零一二三四五六七八九';
function num(s: string) {
  if (/^\d+$/u.test(s)) return Number(s);
  if (s === '半') return 30;
  const parts = s.replaceAll('两', '二').split('十');
  return parts.length === 2
    ? (parts[0] ? cnDigits.indexOf(parts[0]) : 1) * 10 + (parts[1] ? cnDigits.indexOf(parts[1]) : 0)
    : cnDigits.indexOf(s);
}

export function localClock(text: string) {
  return [...text.matchAll(clockPattern)].map(match => ({ label: match[0], minute: Number(match[1]) * 60 + Number(match[2]) }));
}

export function replyDeadline(text: string, at: number) {
  if (!/^(?:(?:只|继续)?(?:跟进|等))?(?:到|截至|截止(?:到|至)?|直到|看至)\s*/u.test(text)) return;
  const date = dateOf(text, at);
  if (!date) return;
  const clocks = localClock(text);
  if (clocks.length > 1) return;
  let minute = clocks[0]?.minute;
  const postMeridiem = /(?:中午|下午|傍晚|晚上)\s*\d{1,2}:/u.test(text);
  if (minute !== undefined && postMeridiem && minute < 12 * 60) minute += 12 * 60;
  if (minute !== undefined && minute >= 12 * 60 && minute < 13 * 60 && /凌晨\s*12:/u.test(text)) minute -= 12 * 60;
  if (minute === undefined) {
    const raw = /(?:(凌晨|上午|中午|下午|傍晚|晚上))?\s*([\d零一二两三四五六七八九十]{1,3})[点时](?:([\d零一二两三四五六七八九十]{1,3}|半)分?)?/u.exec(text);
    if (!raw) return;
    const h = num(raw[2]), m = raw[3] ? num(raw[3]) : 0;
    if (h < 0 || h > 23 || m < 0 || m > 59 || (raw[1] && h > 12)) return;
    const post = raw[1] && ['中午', '下午', '傍晚', '晚上'].includes(raw[1]);
    minute = (post && h < 12 ? h + 12 : raw[1] === '凌晨' && h === 12 ? 0 : h) * 60 + m;
  }
  date.date.setHours(Math.floor(minute / 60), minute % 60);
  const deadline = date.date.getTime();
  return deadline > at ? deadline : undefined;
}

export type ReplyAppointment = {
  day: string;
  dayLabel: string;
  when: string;
  minute: number;
  place: string;
  cutoff?: { label: string; minute: number; action: string };
};

export function replyAppointment(body: string, at: number): ReplyAppointment | undefined {
  // Keep explicit invitation details only. A guessed date, place or time is
  // never used to classify a reply or prepare a correction.
  const text = body.normalize('NFKC');
  const cutoffPattern = /(?:(入场|开场|签到|出发|检票)(?:时间|截止)?\s*[:：]?\s*(\d{1,2}:\d{2})|(\d{1,2}:\d{2})\s*(入场|开场|签到|出发|检票))(?!\s*(?:或|到|至|[-~]))/gu;
  const cutoffs = [...text.matchAll(cutoffPattern)];
  const segments = (cutoffs.length === 1 ? text.replace(cutoffPattern, '') : text).split(/[。.!！?？；;\n]/u);
  const dated = segments.flatMap(line => {
    const date = dateOf(line, at);
    const [slot, alternative] = localClock(line);
    const place = /(?:地点|碰面地点|见面地点)\s*[:：]\s*([\p{L}\p{N}· \-]{2,32})(?=[，,、。；;\n]|$)/u.exec(line)?.[1]
      ?? /\d{1,2}:\d{2}\s*(?:在)?([\p{L}\p{N}· \-]{2,32}?)(?:集合|碰面|见面|会合|见)(?=[\s，,、。；;!?！?]|$)/u.exec(line)?.[1];
    if (!date || !slot || alternative || !place?.trim() || /或者|备选|假如|时区|[上下]午\s*\d{1,2}:|\b(?:UTC|GMT)\b/iu.test(line)) return [];
    return [{ day: localDate(date.date.getTime()), dayLabel: date.label, when: slot.label, minute: slot.minute, place: place.trim() }];
  });
  // Message structure can vary. Ambiguity stays at “等确认”.
  if (dated.length !== 1) return;
  const [appointment] = dated;
  const cutoff = cutoffs.length === 1 ? localClock(cutoffs[0][2] ?? cutoffs[0][3])[0] : undefined;
  if (!cutoff || cutoff.minute <= appointment.minute) return appointment;
  return { ...appointment, cutoff: { ...cutoff, action: cutoffs[0][1] ?? cutoffs[0][4] } };
}
