import { privacyOnlyVoiceUpdate, type VoiceInvitation } from './personal-invitation-voice';
import type { SourceSample } from './companion-contract';
import { meetingClock, meetingDateMatches } from './companion-meeting';
import type { InvitationField, InvitationIssue, PersonalInvitation } from './personal-invitation-contract';
import {
  invitationEvidence, invitationFacts, type InvitationCalendarCoverage, type InvitationFacts,
} from './personal-invitation-evidence';
import {
  hasInvitationDay, invitationAt, invitationClockOf, invitationDayName, invitationDayOf, invitationDays, invitationDestination, invitationMinute,
  invitationName, invitationOmitCode, invitationPlaces, invitationPrivacyOnly, invitationSourceDeclines,
  invitationText, invitationTimes, unspecifiedPlace, type InvitationIntent,
} from './personal-invitation-language';

export { invitationPrivacyOnly, invitationSourceDeclines, recognizeInvitation, type InvitationIntent } from './personal-invitation-language';
export type { InvitationCalendarCoverage } from './personal-invitation-evidence';

interface InvitationInput {
  samples: readonly SourceSample[];
  calendarCoverage?: readonly InvitationCalendarCoverage[];
  now: number;
}

interface InvitationChoices {
  admission?: number;
  calendarAnswer?: { from: number; until: number };
  separateCancellations?: string[];
}

interface InvitationPrior {
  intent: InvitationIntent;
  choices: InvitationChoices;
  body?: string;
}

export interface InvitationState {
  intent: InvitationIntent;
  choices: InvitationChoices;
  facts: InvitationFacts;
  prior?: InvitationPrior;
  view: PersonalInvitation;
}

const noFacts = (): InvitationFacts => ({ mail: [], busy: [], coverage: [] });
const unique = <T>(values: T[]) => [...new Set(values)];
const known = <T>(value: T | undefined): value is T => value !== undefined;
const rangeOf = (from: number, admissionAt?: number) => ({ from, until: Math.max(from + invitationMinute, admissionAt ?? 0) });

function covers(coverage: readonly InvitationCalendarCoverage[], from: number, until: number) {
  let reached = from;
  for (const range of coverage) {
    if (range.from > reached) break;
    reached = Math.max(reached, range.until);
    if (reached >= until) return true;
  }
  return false;
}

export function invitationCalendarRange(state: InvitationState): InvitationCalendarCoverage | undefined {
  const from = state.view.meetingAt;
  if (!state.intent.wantsCalendar || from === undefined || state.view.status === 'held' ||
      state.view.issues.some(issue => issue.kind === 'reservation_cancelled')) return;
  return rangeOf(from, state.view.admissionAt);
}

function localDayLabel(day: string) {
  const date = new Date(`${day}T00:00:00`);
  return `${date.getMonth() + 1}月${date.getDate()}日（${invitationDayName(day)}）`;
}

function issueText(issues: InvitationIssue[], title: string, meetingAt?: number) {
  if (!issues.length) return meetingAt === undefined ? `${title} · 草稿已保留` : `${title} · ${invitationClockOf(meetingAt)} · 待核对`;
  const cancellation = issues.find(issue => issue.kind === 'reservation_cancelled');
  if (cancellation) return cancellation.label;
  const main = issues.filter(issue => issue.kind === 'source_conflict' || issue.kind === 'time_conflict');
  if (main.length) {
    const details = main.map(issue => issue.label);
    const question = main.some(issue => issue.field === 'location') && main.some(issue => issue.field === 'time')
      ? '从哪个入口进、几点见？'
      : main.some(issue => issue.field === 'location') ? '从哪个入口进？'
        : main[0].proposedAt !== undefined ? `${invitationClockOf(main[0].proposedAt)} 见面来得及吗？` : '按哪个时间？';
    return `${details.join('。')}。${question}`;
  }
  return issues.map(issue => issue.label).join('。').replace(/([！？。])。/gu, '$1');
}

function draftBody(recipient: string | undefined, day: string | undefined, meetingAt: number | undefined, location: string | undefined, admissionAt: number | undefined) {
  const arrangement = [day && localDayLabel(day), meetingAt !== undefined && invitationClockOf(meetingAt), location && `在${location}`].filter(Boolean).join(' ');
  if (!arrangement) return;
  const begins = recipient ? `${recipient}，` : '';
  const ends = admissionAt === undefined ? '' : `${invitationClockOf(admissionAt)} 入场。`;
  return `${begins}${arrangement}见面。${ends}`;
}

function project(state: InvitationState, now: number, version: number, previous?: PersonalInvitation): InvitationState {
  const { intent, facts, choices } = state;
  const { day, activity, recipient, channel, email } = intent;
  const addressee = recipient ?? email;
  const issues: InvitationIssue[] = [];
  const cancellations = (facts.cancellations ?? []).filter(notice => notice.confirmed || !choices.separateCancellations?.includes(notice.key));
  if (cancellations.length) issues.push({ kind: 'reservation_cancelled', label: cancellations.some(notice => notice.confirmed)
    ? '原预约已取消。要另约吗？' : '收到取消通知。取消的是这次预约吗？' });
  const mailTimes = unique(facts.mail.map(fact => fact.minutes).filter(known));
  const mailLocations = unique(facts.mail.map(fact => fact.location).filter(known));
  const admissionMinutes = choices.admission !== undefined && mailTimes.includes(choices.admission)
    ? choices.admission : mailTimes.length === 1 ? mailTimes[0] : undefined;
  const admissionAt = day && admissionMinutes !== undefined ? invitationAt(day, admissionMinutes) : undefined;
  let tentativeMinutes = intent.requestedTime;
  if (tentativeMinutes === undefined && intent.leadMinutes !== undefined && admissionMinutes !== undefined && admissionMinutes >= intent.leadMinutes) {
    tentativeMinutes = admissionMinutes - intent.leadMinutes;
  }
  const candidate = day && tentativeMinutes !== undefined ? invitationAt(day, tentativeMinutes) : undefined;
  const meetingAt = candidate !== undefined && candidate > now ? candidate : undefined;
  const requestedPlace = !intent.explicitLocation && unspecifiedPlace(intent.requestedLocation) ? undefined : intent.requestedLocation;
  const canonicalPlace = requestedPlace ? mailLocations.filter(place => place.endsWith(requestedPlace)) : [];
  const location = canonicalPlace.length === 1 ? canonicalPlace[0] : requestedPlace ?? (mailLocations.length === 1 ? mailLocations[0] : undefined);
  const visibleDay = day && day >= invitationDayOf(new Date(now)) ? day : undefined;

  if (!visibleDay) issues.push({ kind: 'missing_date', field: 'date', label: '哪天见？' });
  if (mailTimes.length > 1 && admissionMinutes === undefined) issues.push({
    kind: 'source_conflict', field: 'time', label: '邮件里的入场时间不一致',
    options: facts.mail.filter(fact => fact.minutes !== undefined).map(fact => ({
      value: meetingClock(fact.minutes!), label: meetingClock(fact.minutes!), sourceKey: fact.key,
    })),
  });
  if (mailLocations.length > 1 && !requestedPlace) issues.push({
    kind: 'source_conflict', field: 'location', label: '邮件里的入口不一致',
    options: facts.mail.filter(fact => fact.location).map(fact => ({ value: fact.location!, label: fact.location!, sourceKey: fact.key })),
  });
  if (visibleDay && meetingAt === undefined && !issues.some(issue => issue.field === 'time')) issues.push({
    kind: 'missing_time', field: 'time',
    label: intent.wantsMail && intent.leadMinutes !== undefined && admissionMinutes === undefined ? '预约信的入场时间还未核实，几点见？' : '几点碰面？',
  });
  if (!location && !issues.some(issue => issue.field === 'location')) issues.push({
    kind: 'missing_location', field: 'location', label: '在哪儿见？',
  });

  let conflicts: InvitationFacts['busy'] = [];
  let calendarCovered = false;
  if (meetingAt !== undefined && admissionAt !== undefined && meetingAt >= admissionAt) {
    issues.push({ kind: 'time_conflict', field: 'time', label: `碰面时间要早于 ${invitationClockOf(admissionAt)} 入场` });
  } else if (meetingAt !== undefined && intent.wantsCalendar) {
    const { from, until } = rangeOf(meetingAt, admissionAt);
    conflicts = facts.busy.filter(item => item.from < until && item.until > from);
    calendarCovered = covers(facts.coverage, from, until);
    const selfReported = choices.calendarAnswer && choices.calendarAnswer.from === from && choices.calendarAnswer.until >= until;
    if (conflicts.length) {
      const busyUntil = Math.max(...conflicts.map(item => item.until));
      const delayMinutes = Math.ceil((busyUntil - from) / invitationMinute);
      const gapMinutes = 5;
      const suggestion = Math.ceil(busyUntil / invitationMinute) * invitationMinute + gapMinutes * invitationMinute;
      const possible = invitationDayOf(new Date(suggestion)) === visibleDay && (admissionAt === undefined || suggestion < admissionAt);
      issues.push({ kind: 'time_conflict', field: 'time', label: `日历有安排到 ${invitationClockOf(busyUntil)}`,
        ...(possible && { proposedAt: suggestion, delayMinutes, gapMinutes }), });
    } else if (!calendarCovered && !selfReported) {
      issues.push({ kind: 'missing_calendar', field: 'time', label: `${invitationDayName(visibleDay!)} ${invitationClockOf(meetingAt)} 有空吗？` });
    }
  }
  const title = [visibleDay && invitationDayName(visibleDay), activity].filter(Boolean).join('') || '见面邀约';
  const status = state.view.status === 'held' ? 'held' : issues.length ? 'needs_input' : 'review';
  const body = cancellations.length ? undefined : draftBody(recipient, visibleDay, meetingAt, location, admissionAt);
  const view: PersonalInvitation = {
    id: state.view.id, anchor: state.view.anchor, at: state.view.at, version, title, status,
    day: visibleDay, activity, recipient: addressee, channel, meetingAt, admissionAt, location,
    evidence: invitationEvidence(facts.mail, conflicts, visibleDay, calendarCovered, facts.cancellations), issues,
    summary: status === 'held' ? `${title} · 草稿已保留` : issueText(issues, title, meetingAt),
    body, privacy: intent.privacy,
  };
  if (previous && state.prior) {
    const fields: [InvitationField, string | undefined, string | undefined][] = [
      ['date', previous.day, view.day],
      ['time', previous.meetingAt === undefined ? undefined : invitationClockOf(previous.meetingAt), meetingAt === undefined ? undefined : invitationClockOf(meetingAt)],
      ['location', previous.location, location],
      ['recipient', previous.recipient, addressee],
    ];
    const changes = fields.flatMap(([field, before, after]) => before === after ? [] : [{ field, before: before ?? '待定', after: after ?? '待定' }]);
    if (changes.length) view.changes = changes;
    if (changes.length && state.prior.body) view.previousBody = state.prior.body;
  } else if (state.prior && state.view.changes?.length && body === state.view.body) {
    view.changes = state.view.changes;
    view.previousBody = state.view.previousBody;
  }
  return { ...state, view };
}

export function buildInvitation(intent: InvitationIntent, { id, samples, calendarCoverage = [], now }: InvitationInput & { id: string }): InvitationState {
  const view: PersonalInvitation = { id, anchor: `invitation:${id}`, at: now, version: 1, title: '', status: 'needs_input', summary: '', issues: [], evidence: [], privacy: intent.privacy };
  return project({ intent, view, choices: {}, facts: invitationFacts(intent, samples, calendarCoverage, now) }, now, 1);
}

function updateFacts(state: InvitationState, facts: InvitationFacts, now: number, discardPrior = false) {
  // A narrowed calendar recheck can legitimately return a different busy
  // slice. Prior text contains reservation facts, never calendar details.
  const reservationChanged = JSON.stringify(state.facts.mail) !== JSON.stringify(facts.mail) ||
    JSON.stringify(state.facts.cancellations) !== JSON.stringify(facts.cancellations);
  const candidate = project({ ...state, facts,
    prior: reservationChanged || discardPrior ? undefined : state.prior,
  }, now, state.view.version);
  if (JSON.stringify(candidate.view) !== JSON.stringify(state.view)) candidate.view.version++;
  return candidate;
}

export function refreshInvitation(state: InvitationState, { samples, calendarCoverage = [], now, reuseMail, keepCancellation }: InvitationInput & {
  /** Narrow calendar refresh only. The host must already have verified the same mail grant and binding. */
  reuseMail?: boolean;
  /** An empty or unavailable Mail read under the same verified binding cannot clear a cancellation. */
  keepCancellation?: boolean;
}) {
  const facts = invitationFacts(state.intent, samples, calendarCoverage, now);
  if (state.intent.wantsMail && (reuseMail || keepCancellation) && !samples.some(sample => sample.kind === 'mail')) {
    if (reuseMail) facts.mail = state.facts.mail;
    facts.cancellations = state.facts.cancellations;
  }
  return updateFacts(state, facts, now);
}

export function purgeInvitationSources(state: InvitationState, kinds: readonly ('mail' | 'calendar')[], now: number) {
  return updateFacts(state, {
    mail: kinds.includes('mail') ? [] : state.facts.mail,
    cancellations: kinds.includes('mail') ? undefined : state.facts.cancellations,
    busy: kinds.includes('calendar') ? [] : state.facts.busy,
    coverage: kinds.includes('calendar') ? [] : state.facts.coverage,
  }, now, true);
}

export function holdInvitation(state: InvitationState): InvitationState {
  if (state.view.status === 'held') return state;
  return { ...state, view: { ...state.view, version: state.view.version + 1, status: 'held', summary: `${state.view.title} · 草稿已保留` } };
}

export function resumeInvitation(state: InvitationState, now = Date.now()): InvitationState {
  if (state.view.status !== 'held') return state;
  return project({ ...state, view: { ...state.view, status: 'needs_input' } }, now, state.view.version + 1);
}

export function restoreInvitation(state: InvitationState, now: number): InvitationState {
  if (!state.prior || state.view.status === 'held') return state;
  const { intent, choices } = state.prior;
  const sameDay = intent.day === state.intent.day;
  const { privacy, wantsMail, wantsCalendar } = state.intent;
  return project({ ...state, intent: { ...intent, privacy, wantsMail, wantsCalendar }, choices, facts: sameDay ? state.facts : noFacts(), prior: undefined }, now, state.view.version + 1);
}

function revisedFacts(state: InvitationState, intent: InvitationIntent) {
  const old = state.intent;
  const sameReservation = intent.day === old.day && intent.activity === old.activity && intent.mailHint === old.mailHint;

  const facts = sameReservation ? {
    mail: intent.wantsMail ? state.facts.mail : [],
    cancellations: intent.wantsMail ? state.facts.cancellations : undefined,
    busy: intent.wantsCalendar ? state.facts.busy : [],
    coverage: intent.wantsCalendar ? state.facts.coverage : [],
  } : noFacts();
  const changedSlot = !sameReservation || intent.requestedTime !== old.requestedTime ||
    intent.requestedLocation !== old.requestedLocation || intent.leadMinutes !== old.leadMinutes;
  const choices: InvitationChoices = changedSlot ? {
    admission: sameReservation ? state.choices.admission : undefined,
    separateCancellations: sameReservation && intent.wantsMail ? state.choices.separateCancellations : undefined,
  } : { ...state.choices };
  return { facts, choices };
}

function clockMinutes(clock: string) {
  const [hours, minutes] = clock.split(':').map(Number);
  return hours * 60 + minutes;
}

/** Voice fields are already disambiguated by the current model. Only the host
 * can select a draft, a suggested slot, or facts from an authorized source. */
export function applyVoiceInvitation(args: VoiceInvitation, now: number, id: string, state?: InvitationState): InvitationState | undefined {
  if ((args.op === 'create') !== !state) return;
  if (state) {
    if (args.op === 'hold') return holdInvitation(state);
    if (args.op === 'resume') return resumeInvitation(state, now);
    if (state.view.status === 'held') return;
    if (args.op === 'restore') return state.prior && restoreInvitation(state, now);
  }
  const old = state?.intent;
  const day = args.day ?? old?.day;
  let time = args.time;
  if (args.acceptSuggestion) {
    const proposed = state?.view.issues.find(issue => issue.kind === 'time_conflict')?.proposedAt;
    if (!proposed || proposed <= now || day !== old?.day) return;
    time = invitationClockOf(proposed);
  }
  const intent: InvitationIntent = {
    day, activity: args.activity ?? old?.activity, mailHint: args.mailHint ?? old?.mailHint,
    channel: args.channel ?? old?.channel,
    recipient: args.recipient ?? (args.email ? undefined : old?.recipient),
    email: args.email ?? (args.recipient || args.channel === 'lark' ? undefined : old?.email),
    leadMinutes: time ? undefined : args.leadMinutes ?? old?.leadMinutes,
    requestedTime: time ? clockMinutes(time) : args.leadMinutes ? undefined : old?.requestedTime,
    requestedLocation: args.location ?? old?.requestedLocation,
    explicitLocation: args.location ? true : old?.explicitLocation,
    wantsMail: args.mail ?? old?.wantsMail ?? false, wantsCalendar: args.calendar ?? old?.wantsCalendar ?? false,
    privacy: args.omitCode ? ['omit_access_code'] : old?.privacy ?? [],
  };
  if (day && intent.requestedTime !== undefined && invitationAt(day, intent.requestedTime) === undefined) return;
  if (!state || !old) return buildInvitation(intent, { id, samples: [], now });
  const { facts, choices } = revisedFacts(state, intent);
  if (args.admission) {
    const admission = clockMinutes(args.admission);
    if (!facts.mail.some(fact => fact.minutes === admission)) return;
    choices.admission = admission;
  }
  if (args.unrelatedCancellation) {
    if (!facts.cancellations?.length || facts.cancellations.some(notice => notice.confirmed)) return;
    choices.separateCancellations = facts.cancellations.map(notice => notice.key);
  }
  if (!intent.wantsCalendar) delete choices.calendarAnswer;
  if (!intent.wantsMail) {
    delete choices.admission;
    delete choices.separateCancellations;
  }
  const draft = { ...state, intent, facts, choices };
  if ((args.available || args.acceptSuggestion) && intent.wantsCalendar) {
    const range = invitationCalendarRange(project(draft, now, state.view.version));
    if (!range) return;
    choices.calendarAnswer = range;
  }
  const sourceChanged = old.wantsMail !== intent.wantsMail || old.wantsCalendar !== intent.wantsCalendar;
  if (privacyOnlyVoiceUpdate(args)) return project({ ...state, intent }, now, state.view.version + 1);
  const prior = sourceChanged ? undefined : { intent: old, choices: state.choices, body: state.view.body };
  return project({ ...draft, prior }, now, state.view.version + 1, state.view);
}

const correction = /(?:等等|改口|改|换|调整|挪|定在|就定|还是|选|换作|我说的是|不对)/u;
const affirmative = /赶得及|在附近|就在那边|没有安排|没安排|没有冲突|没冲突|有空|空着|可以到|能到|没问题|来得及/u;
const uncertain = /大概|估计|可能|应该|不确定|不一定|不能|没空|来不及|赶不及|是不是|要是|如果|^要不|[?？]$|下下周|大后天|上周/u;
const directReply = /^(?:我看|我说|就在附近|就在那边|有空|没安排|没有安排|来得及|赶得及|周[一二三四五六日天]|星期|明天|后天|今天|[0-9一二两三四五六七八九十]+(?:[:点])|(?:早上|上午|中午|下午|晚上)[0-9一二两三四五六七八九十])/u;
const thirdParty = /(?:[他她对方别人]|没(?:人|说)|说是|据说|转述|引用|转发|问问|询问|好像).{0,12}(?:赶得及|有空|没有安排|没安排|没冲突|能到|在附近|来得及)|(?:对方|[他她]|小[\p{Script=Han}]{1,2}).{0,8}(?:说|回复|告诉)/u;
export const invitationSeparateCancellation = (input: string) => /^(?:那封|这封)?(?:通知|邮件)?(?:取消的是|取消了)(?:另一个预约|另一场|另一单|另一张票|另外的预约)[,，。;；]\s*(?:这次|原来的|原)预约(?:还|仍然)?有效[。.!！]?$/u.test(invitationText(input));

function revisedDestination(state: InvitationState, text: string, now: number) {
  if (!/^(?:改用|换用|请用|用|通过|在)?\s*(?:飞书|邮件|电子邮件)\s*(?:发给|发消息给|通知|告诉)\s*[^，,。；;!?？]{2,260}[。.]?$/u.test(text)) return;
  const { channel, email, recipient } = invitationDestination(text);
  if (!channel || channel === 'lark' && !recipient || channel === 'mail' && !email && !recipient) return;
  const intent: InvitationIntent = { ...state.intent, channel, email, recipient };
  if (JSON.stringify(intent) === JSON.stringify(state.intent)) return;
  const prior: InvitationPrior = { intent: state.intent, choices: state.choices, body: state.view.body };
  return project({ ...state, intent, prior }, now, state.view.version + 1, state.view);
}

function authoredCorrection(text: string) {
  // Handle a rejected old value before the explicit new value, but retain both
  // location and time when the user supplies them together.
  return text.replace(/^(?:不是|不要按|别按)[^，,。;；]+[，,。;；]\s*(?=(?:改|换|就|是))/u, '');
}

export function reviseInvitation(state: InvitationState, input: string, now: number): InvitationState | undefined {
  if (input.length > 1500) return;
  const text = invitationText(input);
  if (/^(?:先?不查|不用查|先保留草稿|先存草稿|时间先不定|留在草稿里|暂缓邀约)[。.!！]?$/u.test(text)) return holdInvitation(state);
  if (/^(?:继续这个邀约|继续这次邀约|恢复这个邀约|恢复邀约|继续核对)[。.!！]?$/u.test(text)) return resumeInvitation(state, now);
  if (state.view.status === 'held') return;
  if (invitationPrivacyOnly(text)) {
    if (state.intent.privacy.includes('omit_access_code')) return state;
    const intent: InvitationIntent = { ...state.intent, privacy: ['omit_access_code'] };
    return project({ ...state, intent }, now, state.view.version + 1);
  }
  if (invitationSeparateCancellation(text) && state.facts.cancellations?.length && !state.facts.cancellations.some(notice => notice.confirmed)) {
    const choices = { ...state.choices, separateCancellations: state.facts.cancellations.map(notice => notice.key) };
    return project({ ...state, choices }, now, state.view.version + 1);
  }
  if (/^(?:取消修改|撤销修改|还是原来的|恢复原稿|用原稿)[。.!！]?$/u.test(text) && state.prior) return restoreInvitation(state, now);
  const destination = revisedDestination(state, text, now);
  if (destination) return destination;
  if (!text || uncertain.test(text) || thirdParty.test(text) || /^(?:翻译|总结|解释|复述|举例|引用|然后发|发吧|发出去|发消息|帮我发|请发|他(?:说|回复)|她(?:说|回复))/u.test(text)) return;
  const pending = state.view.status === 'needs_input';
  const declined = invitationSourceDeclines(text);
  const isCorrection = correction.test(text) || declined.mail || declined.calendar;
  const adjusted = authoredCorrection(text);
  const days = invitationDays(adjusted, now);
  const places = invitationPlaces(adjusted, pending || isCorrection);
  if (!isCorrection && !pending) return;
  if (!isCorrection && !directReply.test(adjusted) && !places.length && !affirmative.test(adjusted)) return;
  if (days.length > 1 || hasInvitationDay(adjusted) && !days.length || places.length > 1 || /或者|二选一|等你选|再看看|还是几点/u.test(adjusted)) return;
  const previousAt = state.view.meetingAt ?? state.view.admissionAt;
  const near = previousAt === undefined ? undefined : new Date(previousAt).getHours() * 60 + new Date(previousAt).getMinutes();
  const admissionClauses = adjusted.split(/[，,。；;]/u).filter(phrase => /入场(?:改|时间|定)|(?:按|选|改成).{0,13}入场|(?:点|:\d{2}).{0,6}入场/u.test(phrase));
  const admissionTimes = admissionClauses.flatMap(phrase => invitationTimes(phrase, near));
  const meetClauses = adjusted.split(/[，,。；;]/u).filter(phrase => !admissionClauses.includes(phrase));
  const times = unique(meetClauses.flatMap(phrase => invitationTimes(phrase, near)));
  if (times.length > 1 || unique(admissionTimes).length > 1) return;
  const old = state.intent;
  const day = days[0] ?? old.day;
  if (day && day < invitationDayOf(new Date(now))) return;
  const available = affirmative.test(adjusted);
  const suggestedAt = state.view.issues.find(issue => issue.kind === 'time_conflict')?.proposedAt;
  const suggested = suggestedAt === undefined ? undefined : new Date(suggestedAt).getHours() * 60 + new Date(suggestedAt).getMinutes();
  const takesSuggestion = available && day === old.day && suggested !== undefined && (times[0] === undefined || times[0] === suggested);
  const wanted = takesSuggestion ? suggested : times[0];
  const calendarOnly = available && !takesSuggestion && !isCorrection && !/见面|碰面|集合/u.test(adjusted);
  const name = invitationName(/(?:收件人|联系人|约的人)\s*(?:改为|改成|换成|换作|是)\s*([^，,。；;]+)[。.]?$/u.exec(adjusted)?.[1]);
  const requestedTime = wanted !== undefined && !calendarOnly ? wanted : old.requestedTime;
  const requestedLocation = places[0] ?? old.requestedLocation;
  const intent: InvitationIntent = { ...old, day, recipient: name ?? old.recipient, email: name ? undefined : old.email, requestedTime, requestedLocation,
    ...(places.length && old.explicitLocation && { explicitLocation: undefined }),
    wantsMail: old.wantsMail && !declined.mail, wantsCalendar: old.wantsCalendar && !declined.calendar,
    privacy: invitationOmitCode(adjusted) ? ['omit_access_code'] : old.privacy,
  };
  const { facts, choices } = revisedFacts(state, intent);
  if (admissionTimes[0] !== undefined) {
    if (!facts.mail.some(fact => fact.minutes === admissionTimes[0])) return;
    choices.admission = admissionTimes[0];
  }
  const draft = { ...state, facts, choices, intent };
  if (available && state.intent.wantsCalendar && (!hasInvitationDay(adjusted) || !day || meetingDateMatches(adjusted, day, now))) {
    const candidate = project(draft, now, state.view.version);
    const range = invitationCalendarRange(candidate);
    const meetingAt = candidate.view.meetingAt;
    if (range && meetingAt !== undefined && (wanted === undefined || invitationAt(day!, wanted) === meetingAt)) choices.calendarAnswer = range;
  }
  if (JSON.stringify(old) === JSON.stringify(intent) && JSON.stringify(state.choices) === JSON.stringify(choices)) return;
  const prior = old.wantsMail !== intent.wantsMail || old.wantsCalendar !== intent.wantsCalendar ? undefined :
    { intent: old, choices: state.choices, body: state.view.body };
  return project({ ...draft, prior }, now, state.view.version + 1, state.view);
}
