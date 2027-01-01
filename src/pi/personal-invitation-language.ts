import { meetingClock } from './companion-meeting';
import { outgoingEmail } from './companion-outgoing-contract';

const numberPattern = '[零〇一二两三四五六七八九十0-9]{1,3}';
const weekdayPattern = '(?:周|星期|礼拜)[一二三四五六日天]';
const dayPattern = new RegExp(`(?:(?:\\d{4})[年/-])?${numberPattern}[月/-]${numberPattern}(?:[日号]|(?=\\s|$|[，,。；;、]))|(?:下周|本周|这周|这个周|下个周|下个星期|这个星期)[一二三四五六日天]|[本这下]?${weekdayPattern}|今天|明天|后天`, 'gu');
const clockPattern = new RegExp(`(?<![零〇一二两三四五六七八九十0-9])(?<!\\d:)(凌晨|早上|上午|中午|下午|傍晚|晚上)?\\s*(?:(\\d{1,2}):([0-5]\\d)(?![\\d:])|(${numberPattern})[点时](半|一刻|三刻|${numberPattern}分?)?)`, 'gu');
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export const invitationMinute = 60_000;

export function invitationNumber(text: string) {
  const value = text.replace(/两/gu, '二').replace(/〇/gu, '零');
  if (/^\d+$/u.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  if (value.length === 1 && digits.includes(value)) return digits.indexOf(value);
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(value);
  if (tens) return (tens[1] ? digits.indexOf(tens[1]) : 1) * 10 + (tens[2] ? digits.indexOf(tens[2]) : 0);
  return NaN;
}

const padded = (value: number) => String(value).padStart(2, '0');

export function invitationDayOf(date: Date) {
  return [date.getFullYear(), padded(date.getMonth() + 1), padded(date.getDate())].join('-');
}

export function invitationDayName(day: string) {
  return weekdays[new Date(`${day}T00:00:00`).getDay()] ?? day;
}

export function invitationClockOf(at: number) {
  const date = new Date(at);
  return meetingClock(date.getHours() * 60 + date.getMinutes());
}

function dayFor(token: string, now: number) {
  const date = new Date(now);
  const numeric = /^(?:(\d{4})[年/-])?([^月/-]+)[月/-]([^日号]+)[日号]?$/u.exec(token);
  if (numeric) {
    let year = numeric[1] ? Number(numeric[1]) : date.getFullYear();
    const month = invitationNumber(numeric[2]);
    const day = invitationNumber(numeric[3]);
    if (!numeric[1] && month === 1 && date.getMonth() === 11) year++;
    const chosen = new Date(year, month - 1, day);
    if (chosen.getFullYear() !== year || chosen.getMonth() + 1 !== month || chosen.getDate() !== day) return;
    return invitationDayOf(chosen);
  }
  const relative = ['今天', '明天', '后天'].indexOf(token);
  if (relative !== -1) {
    date.setDate(date.getDate() + relative);
    return invitationDayOf(date);
  }
  const weekday = '日一二三四五六'.indexOf(token.slice(-1).replace('天', '日'));
  if (weekday < 0) return;
  const delta = /^(?:本|这|下)/u.test(token)
    ? (weekday || 7) - (date.getDay() || 7) + (token.startsWith('下') ? 7 : 0)
    : (weekday - date.getDay() + 7) % 7;
  date.setDate(date.getDate() + delta);
  return invitationDayOf(date);
}

export function invitationDays(text: string, now: number) {
  return [...new Set([...text.matchAll(dayPattern)].flatMap(match => dayFor(match[0], now) ?? []))];
}

export function hasInvitationDay(text: string) {
  return [...text.matchAll(dayPattern)].length > 0;
}

export function invitationAt(day: string, minutes: number) {
  const date = new Date(`${day}T00:00:00`);
  date.setHours(Math.floor(minutes / 60), minutes % 60);
  // Spring-forward leaves some local times nonexistent.
  if (date.getHours() * 60 + date.getMinutes() !== minutes || invitationDayOf(date) !== day) return;
  const timestamp = date.getTime();
  // Do not choose between the two occurrences of the repeated local hour.
  const nextDay = new Date(`${day}T00:00:00`);
  nextDay.setDate(nextDay.getDate() + 1);
  const fold = date.getTimezoneOffset() - nextDay.getTimezoneOffset();
  if (fold < 0 && invitationClockOf(timestamp - fold * invitationMinute) === invitationClockOf(timestamp)) return;
  return timestamp;
}

export function invitationTimes(text: string, near?: number) {
  const choices: number[] = [];
  // A date is a separate token even in compact speech transcripts such as
  // “周六13:30” or “周六一点半”. Keep the digit guard inside clock tokens.
  const withoutDates = text.replace(dayPattern, ' ');
  for (const match of withoutDates.matchAll(clockPattern)) {
    const [, part, clockHour, clockMinute, spokenHour, spokenMinute] = match;
    let hour = invitationNumber(clockHour ?? spokenHour);
    const minute = clockMinute ? Number(clockMinute) : !spokenMinute ? 0 :
      ({ 半: 30, 一刻: 15, 三刻: 45 })[spokenMinute as '半' | '一刻' | '三刻'] ?? invitationNumber(spokenMinute.replace(/分$/u, ''));
    if (minute > 59 || !Number.isFinite(minute) || hour > 23 || !Number.isFinite(hour)) continue;
    if (part && (!hour || hour > 12)) continue;
    if (part === '中午' && hour < 5) hour += 12;
    if (/下午|傍晚|晚上/u.test(part ?? '') && hour < 12) hour += 12;
    if (/凌晨|早上|上午/u.test(part ?? '') && hour === 12) hour = 0;
    if (part || clockHour || hour > 12 || hour === 0) {
      choices.push(hour * 60 + minute);
      continue;
    }
    // Clear prior time context can resolve an otherwise unspecified part of day.
    const alternatives = [(hour % 12) * 60 + minute, (hour % 12 + 12) * 60 + minute];
    const nearby = near === undefined ? [] : alternatives.filter(option => Math.abs(option - near) <= 3 * 60);
    choices.push(...(nearby.length === 1 ? nearby : alternatives));
  }
  return [...new Set(choices)];
}

const locationEnds = '(?:入口|出口|检票口|门口|广场|大堂|大厅|站口|北门|东门|南门|西门|正门|[A-Z\\d]+号门|[A-Z\\d]+门|咖啡店|咖啡馆|车站|地铁站|酒店|商场|会议室|工作室|书店|门前)';
const locationAllowed = new RegExp(`^[\\p{Script=Han}A-Z0-9· ]{0,22}${locationEnds}$`, 'u');

export function invitationPlace(text: string) {
  const value = text.trim().replace(/[。.!！]$/u, '');
  if (!locationAllowed.test(value) || /扫码|二维码|入场码|取票码|条码|核销码|验证码|密码|口令|门票|请|在|是|和|别|不|改|了|可能|原定|还是|或者|周[一二三四五六日天]|见面|从/u.test(value)) return;
  // Digits before a named gate are legitimate, but free-form numeric tokens
  // and mixed identifiers are not location facts.
  if (/\d{3,}|[A-Z]{2,}\d{2,}|\d{2,}[A-Z]{2,}/u.test(value)) return;
  return value;
}

export function invitationPlaces(text: string, direct = false) {
  const results: string[] = [];
  const pattern = new RegExp(`(?:入口|集合地点|碰面地点|汇合地点|入场地点|地点)\\s*[:：是为]\\s*([\\p{Script=Han}A-Z0-9· ]{1,26})|(?:从|在|改到|改去|改在|地点改成|入口改成|改成|改为|换到|换成)\\s*([\\p{Script=Han}A-Z0-9· ]{0,24}?${locationEnds})(?=$|[，,。；;！!\\s、]|入场|检票|集合|碰头|碰面|见|进场|进入|进去|进|等|门口)`, 'gu');
  for (const match of text.matchAll(pattern)) {
    const place = invitationPlace(match[1] ?? match[2]);
    if (place) results.push(place);
  }
  if (direct) for (const part of text.split(/[，,。；;、]/u)) {
    const candidate = part.trim().replace(/^(?:就|还是|选|用|走|去|到|我选|我们走)/u, '').replace(/(?:见面|碰面|集合|见)$/u, '');
    const place = invitationPlace(candidate);
    if (place) results.push(place);
  }
  return [...new Set(results)];
}

export const unspecifiedPlace = (place?: string) => !place || /^(?:入口|门口|大门口|出口|检票口|大厅|大堂|广场)$/u.test(place);

export interface InvitationIntent {
  day?: string;
  activity?: string;
  mailHint?: string;
  recipient?: string;
  email?: string;
  channel?: 'mail' | 'lark';
  leadMinutes?: number;
  requestedTime?: number;
  requestedLocation?: string;
  explicitLocation?: true;
  wantsMail: boolean;
  wantsCalendar: boolean;
  privacy: 'omit_access_code'[];
}

const meetingVerb = /碰面|见面|门口见|入口见|集合|汇合|会合|碰头|[门厅馆店口站]见/u;
const confirms = /(?:帮我|麻烦|请你?|你帮我|就按|顺便|替我|给我|确认|核对|对一下|对照|查一下|看下|看一下|约一下|约好|先拟|起草|安排|找他|约他|约她|发个邀请|发消息|通知|告诉)/u;
const knownActivity = /(?:看展|参观展览|美术馆|博物馆|艺术馆|画廊|展览|看演出|听音乐会|看电影|看比赛|看球|逛集市|读书会)/u;
const admissionWords = /预约邮件|确认邮件|订票邮件|邮件里的预约|预约信|确认信|入场通知|邮件通知|预约确认|入场邮件|(?:查|核对|对一下|对照|看看|看下).{0,12}(?:邮件|邮箱)/u;
const mailSource = /邮件|邮箱|预约信|确认信|入场通知/u;
const calendarSource = /日历|行程|忙闲/u;
const sourceRead = '(?:查看|检查|核对|核查|查阅|读取|打开|访问|使用|参考|对照|对一下|对下|翻看|查|看|读|用|对)';
const sourceDenial = new RegExp(`(?:别|不要|不用|无需|不需要|不必|请勿|不许|禁止|不能|拒绝|不希望(?:你)?|不想让你|不)\\s*(?:再|继续|去|帮我|替我|碰)?\\s*${sourceRead}`, 'u');
const sourceOnly = new RegExp(`(?:只|仅)\\s*${sourceRead}`, 'u');

export const invitationText = (text: string) => text.normalize('NFKC').replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, '').trim();

export function invitationSourceDeclines(value: string) {
  const text = invitationText(value).replace(/[,，]\s*(?=(?:以及|和|及|与|还有|或者|或|跟)\s*(?:我的|系统|个人)?(?:日历|行程|忙闲|预约邮件|邮件|邮箱|预约信))/gu, ' ');
  let mail = false;
  let calendar = false;
  for (const phrase of text.split(/[,，。;；!！\n]|但(?:是)?|不过|而是|然后|另外(?=\s*(?:请|帮我|再|也))/u)) {
    const mentionsMail = mailSource.test(phrase);
    const mentionsCalendar = calendarSource.test(phrase);
    if (sourceDenial.test(phrase)) {
      mail ||= mentionsMail;
      calendar ||= mentionsCalendar;
    } else if (sourceOnly.test(phrase)) {
      mail ||= mentionsCalendar && !mentionsMail;
      calendar ||= mentionsMail && !mentionsCalendar;
    }
  }
  return { mail, calendar };
}

export function invitationPrivacyOnly(text: string) {
  return /^(?:(?:这封|这条|这份|这次|这个|刚才的)(?:邮件|消息|邀约|邀请|草稿)[,，]?\s*)?(?:请)?(?:先)?(?:别|不要|请勿|不能|不许|无需|不用|禁止|不)\s*(?:再)?(?:发(?:出|送|给)?|带(?:上)?|附(?:上|带)?|包含|写入|提及|透露|提供|分享)\s*(?:入场码|入馆码|取票码|验票码|核验码|核销码|兑换码|票码|票号|二维码|口令|凭证)[。.!！]?$/u.test(invitationText(text));
}

export function invitationOmitCode(text: string) {
  return /(?:别|不要|不能|不许|不发|不带|去掉|删掉|省略|请勿).{0,10}(?:码|二维码|口令|凭证)/u.test(text) ||
    text.split(/[，,。；;]/u).some(invitationPrivacyOnly);
}

export function invitationName(value: string | undefined) {
  if (!value) return;
  const name = value.trim();
  if (!/^[\p{Script=Han}·]{2,9}$|^[A-Za-z][A-Za-z .'-]{1,29}$/u.test(name) ||
      /大家|同事们|他们|她们|自己|一下|提前|下周|明天|后天|见面|一起|碰面|改成|报名|微信|飞书|发个|还有|以及|或者/u.test(name)) return;
  return name;
}

function recipientsFrom(text: string) {
  const lead = /(?:和|跟|叫上)\s*(?!他|她|我|你|它)([\p{Script=Han}·]{2,9}?|[A-Za-z][A-Za-z .'-]{1,29}?)\s*(?=一起|去|周[一二三四五六日天]|这周|下周|明天|后天|今天|看展|看电影|参观|碰面|见面|集合|汇合)/gu;
  const action = /(?:(?<!预)约(?!会|好|一下|提前|信|邮件|确认)|邀请|联系|通知|告诉|发给|发消息给|发(?:飞书|邮件)给)\s*(?!他|她|我|你|它)([\p{Script=Han}·]{2,9}?|[A-Za-z][A-Za-z .'-]{1,29}?)\s*(?=提前|一起|周[一二三四五六日天]|这周|下周|明天|后天|今天|碰面|见面|集合|汇合|[在于到去]|看展|看电影|[，,。；;\d:]|$)/gu;
  const names = new Set<string>();
  for (const pattern of [lead, action]) for (const match of text.matchAll(pattern)) {
    const name = invitationName(match[1].replace(/(?:一起|提早|同|改|帮|发)$/u, ''));
    if (name) names.add(name);
  }
  return [...names];
}

export function invitationDestination(text: string) {
  const channel = /(?:发|用|在|走|通过)\s*飞书|^飞书\s*(?:发|通知)/u.test(text) ? 'lark' :
    /(?:发|用|走|通过)\s*(?:电子)?邮件|邮件(?:告诉|发给)/u.test(text) ? 'mail' : undefined;
  const address = /(?:发给|邮件给|收件人\s*(?:改为|改成|是))\s*([^\s，,。；;]+@[^\s，,。；;]+)/u.exec(text)?.[1];
  const email = outgoingEmail(address?.replace(/[。.]+$/u, ''));
  const [recipient] = recipientsFrom(text);
  return { channel: channel ?? (email ? 'mail' : undefined), email, recipient } as const;
}

export function recognizeInvitation(input: string, now: number): InvitationIntent | undefined {
  if (input.length > 1500) return;
  const text = invitationText(input);
  const declined = invitationSourceDeclines(text);
  if (!text || /^(?:如果|假如|假设|举例|比如|引用|改写|翻译|复述|总结|测试|之前说|他说|她说)|怎么(?:写|约)|如何|[?？]\s*$|每周|每星期|下下周|大后天|上周/u.test(text) ||
      /^(?:不要|不用|别|先别)/u.test(text) && !sourceDenial.test(text.split(/[，,。；;\n]/u)[0]) ||
      /(?:和|跟|约|邀请)[^。,.，；;]{1,28}(?:、|与|以及|还有|和|跟)[^。,.，；;]{1,28}(?:一起|去|碰面|见面|参加)|(?:约|邀请)[^。,.，；;]{1,28}(?:两|三|四|多)人/u.test(text) ||
      recipientsFrom(text).length > 1) return;
  const wantsMail = admissionWords.test(text) && !declined.mail;
  const wantsCalendar = calendarSource.test(text) && !declined.calendar;
  const activity = knownActivity.exec(text)?.[0];
  const { recipient, channel, email } = invitationDestination(text);
  const lead = /(?:提前|提早)\s*(半\s*(?:个)?小时|一刻钟|[零〇一二两三四五六七八九十0-9]{1,3}\s*(?:分钟|(?:个)?小时))/u.exec(text)?.[1];
  const duration = lead && (lead.startsWith('半') ? 30 : lead === '一刻钟' ? 15 :
    invitationNumber(lead.replace(/\s*(?:个)?(?:分钟|小时)$/u, '')) * (lead.endsWith('小时') ? 60 : 1));
  if (!meetingVerb.test(text) && !(recipient && confirms.test(text) && (activity || duration || wantsMail && wantsCalendar))) return;
  if (!confirms.test(text) && !(recipient && meetingVerb.test(text))) return;
  if (!recipient && !email && !(wantsMail && wantsCalendar && /(?:约他|约她|邀约|拟.{0,6}邀请)/u.test(text))) return;
  if (!wantsMail && !wantsCalendar && !/(?:约|邀请|帮我.{0,10}安排|替我|通知|告诉|发给|发消息)/u.test(text)) return;
  const days = invitationDays(text, now);
  const times = invitationTimes(text);
  const places = invitationPlaces(text);
  const mailHint = /[“「《]([^”」》\n]{3,60})[”」》]\s*(?:的)?(?:预约|邮件|确认信|入场须知)/u.exec(text)?.[1];
  return {
    day: days.length === 1 && days[0] >= invitationDayOf(new Date(now)) ? days[0] : undefined,
    activity, mailHint, recipient, channel, email,
    leadMinutes: typeof duration === 'number' && duration > 0 && duration <= 12 * 60 ? duration : undefined,
    requestedTime: times.length === 1 ? times[0] : undefined,
    requestedLocation: places.length === 1 ? places[0] : undefined,
    wantsMail,
    wantsCalendar,
    privacy: invitationOmitCode(text) ? ['omit_access_code'] : [],
  };
}
