import type { ContactChoice } from '../companion-contacts';
import type { MeetingInput, MeetingPartyInput, WatchTarget } from '../companion-contract';
import { goalDateField } from './goal-proposal';

export type MeetingDraft = {
  subject?: string;
  day?: string;
  duration?: number;
  deadline?: number;
  count: number;
  parties: Pick<MeetingPartyInput, 'name' | 'role'>[];
};

const delegation = /^(?:请你?|麻烦|帮我|替我|给我)*(?:对(?:一下|齐)|协调(?:一下)?|核对|安排(?:一下)?|约(?:一下)?|持续(?:关注|跟进)|跟进|盯着)/u;
const availability = /(?:时间|档期|空档|空闲|有空|约一下)/u;
const group = /(?:多[方人]|各方|大家|([二两三四五六七八2-8])(?:个)?[方人位])/u;
const rejection = /[\n?？「」“”"'〈〉]|假如|如果|比如|例如|假设|能否|怎么|如何|吗[。!]?$|(?:不要|不用|取消|停止|别再)(?:继续|持续|一直)?(?:跟进|关注|协调|安排|约|盯|留意)|(?:仅|只)(?:查|看|读|跟进)?(?:这|一)次|这一次|一次性/u;
const nameSource = '(?:[\\p{Script=Han}·]{2,5}|[A-Za-z][A-Za-z-]{1,29})';
const roleSource = '(?:组织|联络|对接|场地|领读|主讲|主持|签到|接待|记录|分享|设备|摄影|宣传|报名|技术|运营|设计|采购|销售|市场|统筹|志愿者|负责人|客户|供应商|财务|行政|讲师|嘉宾|后勤)';
const namedRoles = new RegExp(`^(?:由)?(?:(?<name1>${nameSource})(?:负责|担任|做)(?<role1>[\\p{Script=Han}]{1,12})|(?<role2>${roleSource})(?:负责人|由|是|[:：])?(?<name2>${nameSource})|(?<name3>${nameSource})[（(](?<role3>[\\p{Script=Han}]{1,12})[）)])$`, 'u');
const nameOnly = new RegExp(`^${nameSource}$`, 'u');
const schedulePart = /(?:[，,。；;！!])/u;
const dateSource = '(?:(?:\\d{4}[年/-])?\\d{1,2}[月/-]\\d{1,2}[日号]?|今天|明天|后天|大后天|(?:下|本|这)?(?:周|星期|礼拜)[一二三四五六日天])';
const numerals = '零一二三四五六七八九十两\\d';
const noonSource = '(?:中午|正午)';
const clockSource = `(?:(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?[${numerals}]{1,3}(?::\\d{2}|[点时](?:半|[${numerals}]{1,3}分?)?)|${noonSource}(?![${numerals}]|左右|前后|之后|以后))`;
const cutoffPrefix = /(?:跟进到|截止到?|截至|最晚到?|收齐到|等到|直到|截止时间[:：]?|(?:^|[，,；;])到)$/u;
const cutoffSuffix = /^(?:截止|到期|(?:之前|以前|前)(?:[，,。；;！!]|$|收齐|定下来|告诉我|给我|确认|结束|反馈))/u;
const durationTokens = new RegExp(`(?:([${numerals}]{1,4})(?:个)?(半)?小时(?:(半)|([${numerals}]{1,3})分(?:钟)?)?|(半)(?:个)?小时|([${numerals}]{1,4})分钟)`, 'gu');

function chineseNumber(text: string) {
  if (/^\d+$/u.test(text)) return Number(text);
  const digits = '零一二三四五六七八九';
  const [tens, ones, rest] = text.replaceAll('两', '二').split('十');
  if (rest !== undefined || tens.length > 1 || (ones?.length ?? 0) > 1) return NaN;
  if (ones === undefined) return digits.indexOf(tens);
  return (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
}

function dateDay(text: string, now: number) {
  const today = new Date(now);
  const date = new Date(now);
  date.setHours(12, 0, 0, 0);
  const offset = ['今天', '明天', '后天', '大后天'].indexOf(text);
  const weekday = text.match(/^(下|本|这)?(?:周|星期|礼拜)([一二三四五六日天])$/u);
  const numeric = text.match(/^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?$/u);
  if (offset >= 0) {
    date.setDate(date.getDate() + offset);
  } else if (weekday) {
    const day = '一二三四五六日'.indexOf(weekday[2].replace('天', '日'));
    const diff = day - ((date.getDay() + 6) % 7);
    date.setDate(date.getDate() + diff + (weekday[1] === '下' || (!weekday[1] && diff < 0) ? 7 : 0));
  } else if (numeric) {
    const [, year, month, day] = numeric;
    date.setFullYear(year ? +year : today.getFullYear(), +month - 1, +day);
    if (date.getMonth() !== +month - 1 || date.getDate() !== +day) return;
    if (!year && goalDateField(+date).slice(0, 10) < goalDateField(now).slice(0, 10)) {
      date.setFullYear(date.getFullYear() + 1);
      if (date.getMonth() !== +month - 1 || date.getDate() !== +day) return;
    }
  } else return;
  const day = goalDateField(+date).slice(0, 10);
  if (day >= goalDateField(now).slice(0, 10)) return day;
}

function clockTime(text: string) {
  if (new RegExp(`^${noonSource}$`, 'u').test(text)) return '12:00';
  const match = text.match(new RegExp(`^(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?([${numerals}]{1,3})(?::(\\d{2})|[点时](半|[${numerals}]{1,3}分?)?)$`, 'u'));
  if (!match) return;
  const [, period, hours, digits, suffix] = match;
  let hour = chineseNumber(hours);
  const minute = suffix === '半' ? 30 : chineseNumber(digits ?? suffix?.replace('分', '') ?? '0');
  if ((!period && !digits && hour >= 1 && hour <= 12) || (period && hour > 12)) return;
  if (period === '凌晨' && hour === 12) hour = 0;
  if (/下午|傍晚|晚上/u.test(period ?? '') && hour > 0 && hour < 12) hour += 12;
  if (period === '中午' && hour > 0 && hour <= 2) hour += 12;
  if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) {
    return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  }
}

function schedule(text: string, now: number) {
  const events = new Set<string | undefined>();
  const cutoffs = new Set<number | undefined>();
  for (const match of text.matchAll(new RegExp(`(${dateSource})(${clockSource})?`, 'gu'))) {
    const [phrase, dateText, timeText] = match;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + phrase.length);
    const date = dateDay(dateText, now);
    const time = timeText && clockTime(timeText);
    const cutoff = cutoffPrefix.test(before) || cutoffSuffix.test(after);
    if (cutoff) {
      const stamp = date && time ? Date.parse(date + 'T' + time) : NaN;
      cutoffs.add(stamp > now && goalDateField(stamp) === date + 'T' + time ? stamp : undefined);
    } else {
      events.add(date);
    }
  }
  const day = events.size === 1 ? [...events][0] : undefined;
  const deadline = cutoffs.size === 1 ? [...cutoffs][0] : undefined;
  return { day, deadline: day && deadline && goalDateField(deadline).slice(0, 10) > day ? undefined : deadline };
}

function eventDuration(text: string) {
  const durations = new Set<number>();
  const clauses = text.split(/[、，,。；;！!]/u).filter(part => !/(?:跟进|截止|截至|最晚|之前|以内|之内|次提醒)/u.test(part));
  for (const clause of clauses) {
    for (const match of clause.matchAll(durationTokens)) {
      const [, hours, halfBefore, halfAfter, remainder, halfHour, minutes] = match;
      const duration = hours ? chineseNumber(hours) * 60 + (halfBefore || halfAfter ? 30 : remainder ? chineseNumber(remainder) : 0)
        : halfHour ? 30 : chineseNumber(minutes);
      durations.add(duration);
    }
  }
  const duration = [...durations][0];
  return durations.size === 1 && duration >= 1 && duration <= 1440 ? duration : undefined;
}

function participants(text: string) {
  const parsed = new Map<string, string>();
  const list = text.match(/(?:协调(?:一下)?|对一下|核对|跟进|安排(?:一下)?|约(?:一下)?)([^，,。；;！!]{2,90}?)的(?:时间|档期|空档)/u)?.[1]
    ?? text.match(/(?:参会人|参与人|参加人|联系人)(?:是|有|[:：])?([^，,。；;！!]{2,90})/u)?.[1];
  const named = list?.split(/[、和与及]/u);
  if (named && named.length > 1 && named.every(name => nameOnly.test(name) && !/大家|各方|团队|同事|同学|日期|这次/u.test(name))) {
    for (const name of named) if (!namedRoles.test(name)) parsed.set(name, '');
  }
  const clauses = text.replace(delegation, '').split(/[、，,。；;！!]/u);
  if (named?.length && named.every(entry => namedRoles.test(entry))) clauses.push(...named);
  for (const clause of clauses) {
    const part = clause.replace(/^(?:参会人|参与人|参加人|联系人|人员|分工)(?:是|有|[:：])?/u, '')
      .replace(/的(?:时间|档期|空档)$/u, '');
    const [direct, ...tail] = part.split(/[和与及]/u);
    const entries = [direct, ...tail];
    if (tail.length && !entries.every(entry => namedRoles.test(entry))) continue;
    for (const entry of entries) {
      const match = entry.match(namedRoles)?.groups;
      if (!match) continue;
      const name = match.name1 ?? match.name2 ?? match.name3;
      const role = match.role1 ?? match.role2 ?? match.role3;
      const prior = parsed.get(name);
      parsed.set(name, prior && prior !== role ? '' : role);
    }
  }
  return [...parsed].slice(0, 8).map(([name, role]) => ({ name, role }));
}

function eventSubject(text: string) {
  const event = /[\p{Script=Han}\p{L}\d]{0,28}(?:读书会|分享会|讨论会|研讨会|聚会|会议|面试|复盘|活动|聚餐|培训|演练|对齐会|评审会|开幕式|讲座|展览)/u;
  const subjects = text.split(schedulePart).flatMap(clause => {
    const prefix = /^(?:(?:争取|先|要|想|请你?|麻烦|帮我|替我|给我|把|为|给|办|组织|准备|约好?|协调|安排|持续(?:关注|跟进)|跟进)(?:一下)?)+/u;
    const clean = clause.replace(prefix, '').replace(new RegExp('^' + dateSource, 'u'), '').replace(/^(?:办|组织|安排|的|约|这个|这场)+/u, '');
    const match = clean.match(event)?.[0];
    return match ? [match.replace(/(?:的多方|多方)$/u, '')] : [];
  });
  const distinct = [...new Set(subjects)];
  if (distinct.length === 1) return distinct[0];
}

/** Draft extraction is local and inert. Missing details are never populated from permission or identity guesses. */
export function parseMeetingRequest(input: string, now = Date.now()): MeetingDraft | undefined {
  const text = normalizeMeetingText(input);
  if (!text || text.length > 2000 || rejection.test(text)) return;
  const people = participants(text);
  const groupMatch = text.match(group);
  const subject = eventSubject(text);
  const request = text.match(delegation);
  if ((!request && !text.split(schedulePart).some(part => delegation.test(part))) ||
      (!availability.test(text) && !subject) || (!groupMatch && people.length < 2)) return;
  return {
    subject, ...schedule(text.replace(/一下(?=(?:这|下|本)?(?:周|星期|礼拜))/gu, ''), now), duration: eventDuration(text),
    count: Math.max(2, people.length, groupMatch?.[1] ? chineseNumber(groupMatch[1]) : 0), parties: people,
  };
}

function normalizeMeetingText(input: string) {
  return input.replace(/^【语音转写】/u, '').normalize('NFKC').replace(/[ \t]/g, '').trim();
}

const correction = /^(?:等一下|等等|不对|改成|改为|改到|换成|推迟到|提前到|改一下)/u;
const supplementalField = /^(?:补充|跟进到|截止|截至|最晚|活动日期|活动时间|日期|时长|参会人|参与人|参加人|联系人|分工|事项|主题)/u;

export function applyMeetingSupplement(draft: MeetingDraft, input: string, now: number): MeetingDraft {
  const text = normalizeMeetingText(input);
  const amend = correction.test(text);
  const { day, deadline } = schedule(text, now);
  const duration = eventDuration(text);
  const subject = text.match(/^(?:(?:活动)?(?:事项|主题)(?:是|叫|改为?|改成|[:：])?)([^，,。；;！!]{2,80})/u)?.[1]
    ?? eventSubject(text.replace(correction, ''));
  const changes = participants(text.replace(correction, ''));
  const updated = draft.parties.map(p => {
    const replacement = changes.find(c => c.name === p.name);
    return replacement?.role && (!p.role || amend) ? replacement : p;
  });
  for (const person of changes) {
    if (updated.length >= 8) break;
    if (!updated.some(p => p.name === person.name)) updated.push(person);
  }
  const next = {
    day: day && (!draft.day || amend) ? day : draft.day,
    duration: duration && (!draft.duration || amend) ? duration : draft.duration,
    deadline: deadline && (!draft.deadline || amend) ? deadline : draft.deadline,
    subject: subject && (!draft.subject || amend) ? subject : draft.subject,
    count: Math.max(draft.count, updated.length),
    parties: updated,
  };
  if (next.day && next.deadline && goalDateField(next.deadline).slice(0, 10) > next.day) next.deadline = undefined;
  return next;
}

type MeetingRequestText = { voice?: {meeting?: MeetingDraft;useLark?:boolean}; title: string; created: number; supplemented?: string[] };

export function meetingDraft(request: MeetingRequestText): MeetingDraft {
  const parsed: MeetingDraft = request.voice ? request.voice.meeting ?? {count:2,parties:[]} :
    parseMeetingRequest(request.title, request.created) ?? {
    ...schedule(normalizeMeetingText(request.title), request.created), count: 2, parties: [],
  };
  return (request.supplemented ?? []).reduce((draft, text) => applyMeetingSupplement(draft, text, request.created), parsed);
}

export function delegatedMeetingScope(request: MeetingRequestText, contacts: readonly ContactChoice[],
  eligible: readonly WatchTarget[], now = Date.now()) {
  const draft = meetingDraft(request);
  const { subject, day, deadline, duration } = draft;
  if (!subject || !day || !duration || !deadline || deadline <= now || draft.parties.length !== draft.count ||
      (request.voice ? request.voice.useLark !== true :
      !/(?:跟进到|截止到?|截至|收齐到|等到|直到)/u.test(`${request.title}\n${request.supplemented?.join('\n') ?? ''}`) ||
      /(?:不用|不查|不读|不要(?:看|读|查|用))飞书|(?:仅|只)(?:看|用|查|读)/u.test(request.title))) return;
  const parties: MeetingPartyInput[] = [];
  const names = new Set<string>();
  const peers = new Set<string>();
  for (const party of draft.parties) {
    const name = party.name.normalize('NFKC').trim().toLowerCase();
    if (!name || !party.role || names.has(name)) return;
    const matches = contacts.filter(contact => contact.name.normalize('NFKC').trim().toLowerCase() === name);
    if (matches.length !== 1) return;
    const [contact] = matches;
    if (request.voice && !contact.direct || peers.has(contact.sender) || !eligible.some(target => target.kind === 'lark' && target.object === contact.target.object)) return;
    names.add(name);
    peers.add(contact.sender);
    parties.push({ ...party, target: { ...contact.target, filter: subject }, sender: contact.sender });
  }
  const meeting: MeetingInput = { day, duration, parties };
  return { title: subject, deadline, meeting, targets: parties.flatMap(party => party.target ? [party.target] : []) };
}

/** Consume a concise reply only while its original draft is still open. */
export function meetingSupplement(request: MeetingRequestText, input: string, now = Date.now()) {
  const text = normalizeMeetingText(input);
  if (!text || text.length > 280 || rejection.test(text) || /暂停|恢复|重新发|发送|只看|改约|结束|链接|附件/u.test(text)) return;
  const dateOnly = new RegExp(`^${dateSource}$`, 'u');
  const durationOnly = new RegExp(`^(?:[${numerals}]+(?:个)?半?小时(?:半|[${numerals}]+分钟?)?|半(?:个)?小时|[${numerals}]+分钟)$`, 'u');
  const dateAndTime = new RegExp(`^${dateSource}${clockSource}$`, 'u');
  const before = meetingDraft(request);
  const tokens = text.split(/([、，,。；;！!])/u);
  const parts = tokens.filter((part, i) => i % 2 === 0 && part);
  const needsCutoff = !before.deadline && (before.day || parts.some(part => dateOnly.test(part) || /^活动日期|^日期/u.test(part)));
  const implicitCutoff = (part: string) => needsCutoff && dateAndTime.test(part);
  const structured = parts.every(part => dateOnly.test(part) || durationOnly.test(part) || implicitCutoff(part) ||
    supplementalField.test(part) || namedRoles.test(part));
  if (!structured && !correction.test(text) && !supplementalField.test(text)) return;
  const answer = tokens.map((part, i) => i % 2 === 0 && implicitCutoff(part) ? '跟进到' + part : part).join('');
  const canonical = answer.replace(new RegExp(dateSource, 'gu'), part => dateDay(part, now) ?? part);
  const after = applyMeetingSupplement(before, canonical, now);
  if (before.day !== after.day || before.duration !== after.duration || before.deadline !== after.deadline ||
      before.subject !== after.subject || before.count !== after.count ||
      before.parties.length !== after.parties.length || before.parties.some((party, i) =>
        party.name !== after.parties[i].name || party.role !== after.parties[i].role)) return canonical;
}
