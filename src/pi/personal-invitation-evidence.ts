import type { SourceSample } from './companion-contract';
import { meetingDateMatches } from './companion-meeting';
import { sourceDigest } from './companion-sources-process';
import type { InvitationEvidence } from './personal-invitation-contract';
import {
  hasInvitationDay, invitationClockOf, invitationDayName, invitationDayOf, invitationPlaces,
  invitationText, invitationTimes, unspecifiedPlace, type InvitationIntent,
} from './personal-invitation-language';

export interface InvitationCalendarCoverage { from: number; until: number }

interface InvitationMailFact {
  key: string;
  at: number;
  label: string;
  minutes?: number;
  location?: string;
  meetingLocation?: true;
  supersedes?: string;
}

interface InvitationBusyFact { key: string; from: number; until: number }
interface InvitationCancellation { key: string; at: number; confirmed: boolean }

export interface InvitationFacts {
  mail: InvitationMailFact[];
  busy: InvitationBusyFact[];
  coverage: InvitationCalendarCoverage[];
  cancellations?: InvitationCancellation[];
}

const mailKind = /预约|订票|购票|票务|参观|展览|入场|检票|演出|门票|场次/u;
const admission = /入场时间|检票时间|预约时间|场次时间|开始时间|入场时段|入场|检票(?!口)|开场|场次|入馆|参观时间/u;
const ambiguous = /取消|作废|尚未|未成功|失败|预计|可能|大约|待定|左右|最早|最晚|截止|之前|原定|不迟于|请于.{0,10}前|北京时间|当地时间|时区|\b(?:UTC|GMT)\b|[+-]\d{2}:\d{2}/iu;
const cancellation = /已取消|预约取消|预订取消|取消通知|本预约.{0,12}作废|预约失败|订票失败|未预约成功/u;
const activityTerms: Readonly<Record<string, RegExp>> = {
  看展: /展|美术馆|博物馆|艺术馆|画廊/u,
  参观展览: /展|美术馆|博物馆|艺术馆|画廊/u,
  展览: /展|美术馆|博物馆|艺术馆|画廊/u,
  看演出: /演出|演艺|舞台|剧场|剧院/u,
  听音乐会: /音乐会|演奏会|音乐厅/u,
  看电影: /电影|影院|影城/u,
  看比赛: /比赛|赛事|赛场/u,
  看球: /球赛|赛事|赛场/u,
  逛集市: /集市|市集/u,
};

function cleanBody(text: string) {
  return invitationText(text.slice(0, 6000))
    .split(/\n(?:[- ]*(?:转发邮件|转发的邮件|原始邮件|Forwarded message|Original Message)|发件人[:：]|From:)|\n>/iu, 1)[0]
    .replace(/^发件人\s*·[^\n]*\n/u, '');
}

function reservationIdentity(title: string) {
  const identity = title.replace(/[【】「」《》:：·・—\[\]\s]/gu, '')
    .replace(/预约确认|预约成功|入场须知|入场通知|预约信息|更正通知|变更通知|更新通知|预约取消|预订取消|取消通知|已取消|取消|作废|更正|变更|更新/gu, '');
  return identity.length >= 3 ? sourceDigest('personal-invitation-mail', identity) : undefined;
}

function bookingReference(body: string) {
  const refs = [...body.matchAll(/(?:预约|预订|订单)(?:编号|号码|号)\s*[:：#]?\s*([a-z\d][a-z\d-]{3,39})(?![a-z\d-])/giu)];
  const values = new Set(refs.map(match => match[1].toUpperCase()));
  if (values.size === 1) return sourceDigest('personal-invitation-booking', [...values][0]);
}

function attendedEvent(text: string, intent: InvitationIntent) {
  const matches = intent.activity && Object.hasOwn(activityTerms, intent.activity) && activityTerms[intent.activity];
  return !!(intent.mailHint && text.includes(intent.mailHint) || matches && matches.test(text) || intent.activity && text.includes(intent.activity));
}

function mailFacts(sample: SourceSample, intent: InvitationIntent): InvitationMailFact[] {
  if (!intent.day || !sample.key || !Number.isFinite(sample.at)) return [];
  const title = invitationText(sample.title.slice(0, 180));
  if (/^(?:\s*(?:Re|Fw|Fwd)\s*:|回复[:：]|转发[:：])/iu.test(title) || !mailKind.test(title)) return [];
  const body = cleanBody(sample.text);
  const matches = intent.activity && Object.hasOwn(activityTerms, intent.activity) && activityTerms[intent.activity];
  // Relate a reservation to the request before extracting any facts. Date alone
  // does not distinguish two different appointments on the same day.
  if (intent.mailHint ? !title.includes(intent.mailHint) : matches ? !matches.test(`${title}\n${body}`) :
    !!intent.activity && !`${title}\n${body}`.includes(intent.activity)) return [];
  if (!hasInvitationDay(`${title}\n${body}`) || !meetingDateMatches(`${title}\n${body}`, intent.day, sample.at)) return [];
  if (cancellation.test(`${title}\n${body}`)) return [];
  const clock = new Set<number>();
  const locations = new Map<string, boolean>();
  const correction = /更正|更新|变更/u.test(title) && /(?:以本(?:邮件|通知)为准|此前(?:的)?(?:通知|邮件)作废|更正为|更新为|变更为)/u.test(body);
  for (const phrase of `${title}\n${body}`.split(/[\n。；;！!，,]/u)) {
    if (ambiguous.test(phrase)) continue;
    if (admission.test(phrase) && !/开放时间|闭馆|营业时间|开门时间|预约截止/u.test(phrase)) {
      for (const minutes of invitationTimes(phrase)) clock.add(minutes);
    }
    if (/入场|检票|入馆|入口[:：是为]|地点[:：是为]|集合|汇合|碰面|门口见/u.test(phrase)) {
      const meetingLocation = /集合|汇合|碰面|门口见/u.test(phrase);
      for (const location of invitationPlaces(phrase).filter(place => !unspecifiedPlace(place))) {
        locations.set(location, meetingLocation || locations.get(location) === true);
      }
    }
  }
  if (!clock.size && !locations.size) return [];
  const date = invitationDayName(invitationDayOf(new Date(sample.at)));
  const type = correction ? '预约更正' : /须知|指引/u.test(title) ? '入场须知' : '预约确认';
  const identity = correction ? reservationIdentity(title) : undefined;
  const key = /^[^\p{Cc}\p{Cf}]{1,512}$/u.test(sample.key) ? sample.key : '';
  if (!key) return [];
  const base = { key, at: sample.at, label: `${date} · ${type}`, ...(identity && { supersedes: identity }) };
  if (clock.size <= 1 && locations.size <= 1) {
    const [[location, isMeeting] = []] = locations;
    return [{ ...base, minutes: [...clock][0], location, ...(isMeeting && { meetingLocation: true as const }) }];
  }
  // Distinct assertions from one message remain distinct. Do not create a
  // fictitious time/location pair by matching the order of unrelated mentions.
  return [
    ...[...clock].map(minutes => ({ ...base, minutes })),
    ...[...locations].map(([location, isMeeting]) => ({ ...base, location, ...(isMeeting && { meetingLocation: true as const }) })),
  ];
}

function cancellationFacts(intent: InvitationIntent, samples: readonly SourceSample[], mail: InvitationMailFact[]) {
  const claims: InvitationCancellation[] = [];
  const missing = new Set<string>();
  if (!intent.wantsMail || !intent.day) return { claims, missing };
  const positives = samples.filter(sample => mail.some(fact => fact.key === sample.key)).map(sample => ({
    key: sample.key, at: sample.at, identity: reservationIdentity(invitationText(sample.title)),
    reference: bookingReference(cleanBody(sample.text)),
  }));
  for (const sample of samples) {
    if (sample.kind !== 'mail' || !Number.isFinite(sample.at) || !/^[^\p{Cc}\p{Cf}]{1,512}$/u.test(sample.key)) continue;
    const title = invitationText(sample.title.slice(0, 180));
    if (/^(?:\s*(?:Re|Fw|Fwd)\s*:|回复[:：]|转发[:：])/iu.test(title)) continue;
    const body = cleanBody(sample.text);
    const statusLines = `${title}\n${body}`.split(/[\n。；;！!]/u).filter(phrase => !/上次|此前|从前|原来|如需|如果|选项/u.test(phrase));
    if (!statusLines.some(phrase => cancellation.test(phrase))) continue;
    const text = `${title}\n${body}`;
    const explicitDay = hasInvitationDay(text);
    if (explicitDay && !meetingDateMatches(text, intent.day, sample.at)) continue;
    const identity = reservationIdentity(title);
    const reference = bookingReference(body);
    const sameReference = reference ? positives.filter(positive => positive.reference === reference) : [];
    const namedEvent = identity ? positives.filter(positive => positive.identity === identity) : [];
    if (reference && !sameReference.length && namedEvent.length && namedEvent.every(positive => positive.reference)) continue;
    const sameEvent = namedEvent.filter(positive => !reference || !positive.reference || positive.reference === reference);
    const suppliedTiming = statusLines.filter(phrase => admission.test(phrase)).flatMap(phrase => invitationTimes(phrase));
    const timings = [...new Set(suppliedTiming)];
    const exactTime = explicitDay && timings.length === 1 ? sameEvent.filter(positive =>
      mail.some(fact => fact.key === positive.key && fact.minutes === timings[0])) : [];
    const targets = sameReference.length ? sameReference : exactTime.length === 1 ? exactTime : [];
    if (targets.length && targets.every(positive => sample.at < positive.at)) continue;
    if (!sameReference.length && !sameEvent.length && (!explicitDay || !attendedEvent(text, intent))) continue;
    const superseded = targets.filter(positive => sample.at > positive.at);
    for (const target of superseded) missing.add(target.key);
    claims.push({ key: sample.key, at: sample.at, confirmed: superseded.length > 0 });
  }
  return { claims, missing };
}

export function invitationFacts(intent: InvitationIntent, samples: readonly SourceSample[], calendarCoverage: readonly InvitationCalendarCoverage[], now: number): InvitationFacts {
  let mail: InvitationMailFact[] = [];
  const busy: InvitationBusyFact[] = [];
  const corrections = new Map<string, number>();
  const older: { facts: InvitationMailFact[]; title: string }[] = [];
  const bound = intent.day ? new Date(`${intent.day}T00:00:00`) : undefined;
  const tomorrow = bound && new Date(bound.getFullYear(), bound.getMonth(), bound.getDate() + 1).getTime();
  for (const sample of samples) {
    if (sample.kind === 'mail' && intent.wantsMail) {
      const facts = mailFacts(sample, intent);
      if (!facts.length) continue;
      const correction = facts[0].supersedes;
      if (correction) {
        corrections.set(correction, Math.max(corrections.get(correction) ?? 0, sample.at));
        mail.push(...facts);
      } else older.push({ title: invitationText(sample.title), facts });
    } else if (sample.kind === 'calendar' && intent.wantsCalendar && bound && tomorrow &&
      Number.isFinite(sample.at) && typeof sample.validUntil === 'number' && Number.isFinite(sample.validUntil) && sample.validUntil > sample.at &&
      sample.validUntil > Math.max(bound.getTime(), now) && sample.at < tomorrow && /^[^\p{Cc}\p{Cf}]{1,512}$/u.test(sample.key)) {
      // Calendar titles and bodies never enter the derived state.
      busy.push({ key: sample.key, from: sample.at, until: sample.validUntil });
    }
  }
  for (const { title, facts } of older) {
    const identity = reservationIdentity(title);
    if (!identity || (corrections.get(identity) ?? 0) <= facts[0].at) mail.push(...facts);
  }
  const cancelled = cancellationFacts(intent, samples, mail);
  mail = mail.filter(fact => !cancelled.missing.has(fact.key));
  mail.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  busy.sort((a, b) => a.from - b.from || a.until - b.until);
  const coverage = intent.wantsCalendar ? calendarCoverage.filter(range => Number.isFinite(range.from) && Number.isFinite(range.until) && range.until > range.from)
    .map(range => ({ from: range.from, until: range.until })).sort((a, b) => a.from - b.from) : [];
  return { mail, busy, coverage, ...(cancelled.claims.length > 0 && {
    cancellations: cancelled.claims.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key)),
  }) };
}

export function invitationEvidence(mail: InvitationMailFact[], busy: InvitationBusyFact[], day: string | undefined, covered: boolean, cancellations: InvitationCancellation[] = []): InvitationEvidence[] {
  const byKey = new Map<string, InvitationEvidence>();
  for (const notice of cancellations) byKey.set(notice.key, {
    key: notice.key, kind: 'mail', label: '预约取消通知', at: notice.at,
    detail: notice.confirmed ? '原预约已取消' : '待核对是否是这次预约',
  });
  for (const fact of mail) {
    const time = fact.minutes === undefined ? '' : `${String(Math.floor(fact.minutes / 60)).padStart(2, '0')}:${String(fact.minutes % 60).padStart(2, '0')} 入场`;
    const detail = [time, fact.location].filter(Boolean).join(' · ');
    const existing = byKey.get(fact.key);
    if (existing) existing.detail += ` · ${detail}`;
    else byKey.set(fact.key, { key: fact.key, kind: 'mail', label: fact.label, detail, at: fact.at });
  }
  for (const item of busy.slice(0, 4)) byKey.set(item.key, {
    key: item.key, kind: 'calendar', label: '日历', at: item.from,
    detail: `${invitationClockOf(item.from)}–${invitationClockOf(item.until)} 有安排`,
  });
  if (day && covered && !busy.length) byKey.set('calendar-verified', {
    key: 'calendar-verified', kind: 'calendar', label: '日历', detail: `${invitationDayName(day)} · 这个时段没有安排`,
  });
  return [...byKey.values()].slice(0, 12);
}
