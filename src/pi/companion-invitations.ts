import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SourceSample } from './companion-contract';
import {
  outgoingEmail, type CompanionOutgoingDraft, type CompanionOutgoingKind, type CompanionOutgoingReceipt, type LinkedOutgoingRules,
} from './companion-outgoing-contract';
import type { CalendarCoverage, CalendarEvidenceRequest } from './companion-sources-mac';
import { outgoingDispatchConflict } from './companion-outgoing-dialogue';
import { sourceDigest } from './companion-sources-process';
import type { InvitationCommand, PersonalInvitation } from './personal-invitation-contract';
import {
  applyVoiceInvitation, buildInvitation, holdInvitation, invitationCalendarRange, invitationPrivacyOnly, invitationSourceDeclines, purgeInvitationSources, recognizeInvitation,
  refreshInvitation, restoreInvitation, resumeInvitation, reviseInvitation, type InvitationState,
} from './personal-invitation';
import { privacyOnlyVoiceUpdate, voiceInvitation } from './personal-invitation-voice';
import { invitationPlaces } from './personal-invitation-language';

const kinds = ['mail', 'calendar'] as const;
type Kind = typeof kinds[number];
type Binding = { scope: string; binding: string; revision: number };
type Bindings = Partial<Record<Kind, Binding>>;
type Guard = { signal: AbortSignal; check: () => void };
type ErasureRange = { since?: number; until?: number };
type InvitationSnapshot = {
  state: InvitationState;
  bindings: Bindings;
  stamp?: string;
  outgoingAnchor?: string;
  outgoingDestination?: { kind: CompanionOutgoingKind; name?: string; email?: string };
};
type Stored = InvitationSnapshot & {
  correctionOf?: string;
  submittedBase?: InvitationSnapshot;
  updated: number;
};

type Reply = { invitation: PersonalInvitation; invitationSource?: { key: string; label: string; text: string; at?: number } };

export interface InvitationDependencies {
  live(owner: string): boolean;
  automatic?(owner: string): boolean;
  /** Current route identity when both apps and chat data are allowed. */
  stamp(owner: string): string | undefined;
  source(owner: string, kind: Kind): Binding | undefined;
  read(owner: string, kind: Kind, guard: Guard, calendar?: CalendarEvidenceRequest): Promise<SourceSample[]>;
  held?(owner: string, invitationId: string): boolean;
  changed(): void;
  now?: () => number;
}

interface InvitationOutgoing {
  invalidateDraft(owner: string, anchor: string): 'submitted' | 'invalidated';
  forgetLinkedDraft(owner: string, anchor: string): void;
  linkedSubmission(owner: string, anchor: string): CompanionOutgoingReceipt['status'] | undefined;
  prepareLinkedDraft(owner: string, anchor: string, draft: CompanionOutgoingDraft, rules: LinkedOutgoingRules): unknown;
  prepareLinkedCorrection(owner: string, original: string, anchor: string, draft: CompanionOutgoingDraft, rules: LinkedOutgoingRules): unknown;
  view(owner: string): { available: readonly ('lark' | 'mail')[] };
  deliverPrepared?(owner: string, current: () => boolean, anchor: string): Promise<string | undefined>;
}

const changed = () => Error('邀约已变化，请重新核对。');
const waiting = () => Error('先核对上一版的结果。');
const invalid = () => Error('请补充邀约的时间、地点或收件人。');
const paused = () => Error('请先核对可继续的步骤。');
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const invitationId = new RegExp('^' + uuid + '$');
const linkedId = new RegExp('^invitation:(' + uuid + ')(?::(?:correction|draft):[0-9]+)?$');
const recentTurn = 15 * 60_000;
const statusesWithUnknownResult = new Set(['sending', 'queued', 'unknown']);
const inviteReference = /(?:这次|这个|刚才的)邀约/u;
const differentMatter = /提交|交付|跑测试|代码|预算|审批|文件|文章|文档|报告|工单/u;
const localDecision = /^\s*(?:等等|改口|不对|取消修改|撤销修改|还是|改[到成用在为]|挪到|换[成个用]|我说的是|我在|我就在|在附近|就在|来得及|赶得及|先|不查|不用查|时间先|留在草稿|暂缓|继续|恢复|用|请用|通过|飞书|邮件|电子邮件|(?:收件人|联系人|约的人|地点|入口|入场时间)\s*(?:改|选|换))/u;
const localTime = /^\s*(?:周[一二三四五六日天]|星期|明天|后天|今天|上午|中午|下午|傍晚|晚上|[\d零〇一二两三四五六七八九十]+(?:[:点]|月))/u;
const shortAvailability = /^\s*(?:(?:我)?有空|(?:我)?没(?:有)?安排)[。.!！]?\s*$/u;
const localFollowup = (text: string) => inviteReference.test(text) || invitationPrivacyOnly(text) ||
  !differentMatter.test(text) && (localDecision.test(text) || localTime.test(text));

function requestsInvitationSend(text: string) {
  if (/[「」『』“”]/u.test(text) || outgoingDispatchConflict(text) || /(?:草稿|或者)/u.test(text)) return false;
  return /(?:^|[，,；;。])\s*(?:请|然后|再)?(?:用|通过)(?:飞书|邮件|电子邮件)\s*(?:直接)?(?:发给|发送给|发到)\s*[^，,；;。]+/u.test(text);
}

function localSourceDeclines(text: string) {
  const { mail, calendar } = invitationSourceDeclines(text);
  return kinds.filter(kind => kind === 'mail' ? mail : calendar);
}

function fillsInvitationGaps(previous: InvitationState, next: InvitationState) {
  const { view, intent } = previous;
  const pending = (field: string) => view.issues.some(issue => issue.field === field);
  return view.status === 'needs_input' && view.recipient === next.view.recipient &&
    view.channel === next.view.channel && intent.email === next.intent.email &&
    intent.activity === next.intent.activity && intent.mailHint === next.intent.mailHint &&
    intent.wantsMail === next.intent.wantsMail && intent.wantsCalendar === next.intent.wantsCalendar &&
    (pending('date') || view.day === next.view.day) &&
    (pending('location') || view.location === next.view.location) &&
    (view.issues.some(issue => issue.field === 'time' && issue.kind !== 'missing_calendar') ||
      view.meetingAt === next.view.meetingAt && view.admissionAt === next.view.admissionAt);
}

function applyDeclines(item: Stored, state: InvitationState, declined: Kind[]): Stored {
  const bindings = { ...item.bindings };
  for (const kind of declined) delete bindings[kind];
  return { ...item, state, bindings };
}

const sameBinding = (a?: Binding, b?: Binding) =>
  a === b || a?.scope === b?.scope && a?.binding === b?.binding && a?.revision === b?.revision;

function invitationFingerprint(view: PersonalInvitation) {
  const { version: _version, changes: _changes, previousBody: _previousBody, ...facts } = view;
  return sourceDigest(facts);
}

function calendarRows(covered: CalendarCoverage): SourceSample[] {
  return covered.busy.map(({ start, end }) => ({
    kind: 'calendar', key: sourceDigest('invitation-busy', start, end),
    title: '日历忙闲', text: '', at: start, validUntil: end, categories: ['apps'],
  }));
}

function present(item: Stored): PersonalInvitation {
  const { outgoingAnchor, state } = item;
  return { ...state.view, ...(outgoingAnchor !== state.view.anchor && { outgoingAnchor }) };
}

export class PersonalInvitationService {
  private readonly jobs = new Map<string, AbortController>();
  private readonly currentTurns = new Map<string, { id: string; version: number; at: number; sendWhenReady?: true; callId?: string }>();
  private readonly turnTokens = new Map<string, symbol>();
  private readonly restoring = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly db: DatabaseSync, private readonly dep: InvitationDependencies,
    private readonly outgoing: InvitationOutgoing) {
    this.now = dep.now ?? Date.now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_personal_invitations (
        owner TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, updated INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (owner,id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_personal_invitations_recent ON pi_personal_invitations(owner,updated);
      CREATE TABLE IF NOT EXISTS pi_personal_invitation_turns (
        owner TEXT NOT NULL, request TEXT NOT NULL, invitation TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (owner,request)
      ) STRICT;
    `);
  }

  private raw(owner: string, id: string): Stored | undefined {
    const row = this.db.prepare('SELECT body FROM pi_personal_invitations WHERE owner=? AND id=?').get(owner, id);
    return row && JSON.parse(String(row.body)) as Stored;
  }

  private store(owner: string, item: Stored) {
    const { id, at } = item.state.view;
    this.db.prepare(`INSERT INTO pi_personal_invitations (owner,id,at,updated,body) VALUES (?,?,?,?,?)
      ON CONFLICT(owner,id) DO UPDATE SET updated=excluded.updated,body=excluded.body`)
      .run(owner, id, at, item.updated, JSON.stringify(item));
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('SAVEPOINT pi_invitation_change');
    try {
      const result = work();
      this.db.exec('RELEASE pi_invitation_change');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO pi_invitation_change; RELEASE pi_invitation_change');
      throw error;
    }
  }

  private permissionDrops(owner: string, item: InvitationSnapshot): Kind[] {
    const stamp = this.dep.stamp(owner);
    return kinds.filter(kind => !!item.bindings[kind] &&
      (!stamp || stamp !== item.stamp || !sameBinding(item.bindings[kind], this.dep.source(owner, kind))));
  }

  private trimSnapshot<T extends InvitationSnapshot>(item: T, revoked: Kind[]): T {
    if (!revoked.length) return item;
    const bindings = { ...item.bindings };
    for (const kind of revoked) delete bindings[kind];
    return { ...item, state: purgeInvitationSources(item.state, revoked, this.now()), bindings };
  }

  private reconcileItem(owner: string, item: Stored): Stored {
    const revoked = this.permissionDrops(owner, item);
    const base = item.submittedBase;
    const submittedBase = base && this.trimSnapshot(base, this.permissionDrops(owner, base));
    if (!revoked.length && submittedBase === base) return item;
    if (!revoked.length) {
      const safer = { ...item, submittedBase };
      this.store(owner, safer);
      return safer;
    }
    const outgoingAnchor = item.outgoingAnchor;
    const submitted = outgoingAnchor && this.outgoing.linkedSubmission(owner, outgoingAnchor);
    const safer = { ...this.trimSnapshot(item, revoked), submittedBase,
      outgoingAnchor: submitted && submitted !== 'rejected' ? outgoingAnchor : undefined,
      outgoingDestination: submitted && submitted !== 'rejected' ? item.outgoingDestination : undefined };
    this.transaction(() => {
      if (outgoingAnchor) {
        this.outgoing.invalidateDraft(owner, outgoingAnchor);
        if (!submitted || submitted === 'rejected') this.outgoing.forgetLinkedDraft(owner, outgoingAnchor);
      }
      this.store(owner, safer);
    });
    return safer;
  }

  reconcile(owner: string) {
    if (!this.dep.live(owner)) return;
    const rows = this.db.prepare('SELECT body FROM pi_personal_invitations WHERE owner=?').all(owner);
    for (const { body } of rows) this.reconcileItem(owner, JSON.parse(String(body)) as Stored);
  }

  get(owner: string, id: string): PersonalInvitation | undefined {
    if (!this.dep.live(owner) || !invitationId.test(id)) return;
    const item = this.raw(owner, id);
    return item && present(this.reconcileItem(owner, item));
  }

  view(owner: string): PersonalInvitation[] {
    if (!this.dep.live(owner)) return [];
    const rows = this.db.prepare('SELECT body FROM pi_personal_invitations WHERE owner=? ORDER BY at DESC LIMIT 100').all(owner);
    return rows.map(({ body }) => present(this.reconcileItem(owner, JSON.parse(String(body)) as Stored)));
  }

  private required(owner: string, id: string, version: number): Stored {
    if (!this.dep.live(owner) || typeof id !== 'string' || !invitationId.test(id) || !Number.isSafeInteger(version)) throw changed();
    const item = this.raw(owner, id);
    if (!item) throw changed();
    const live = this.reconcileItem(owner, item);
    if (live.state.view.version !== version) throw changed();
    return live;
  }

  private guard(owner: string, current: () => boolean, work: (guard: Guard) => Promise<Reply>): Promise<Reply> {
    this.jobs.get(owner)?.abort(changed());
    const controller = new AbortController();
    this.jobs.set(owner, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const stamp = this.dep.stamp(owner);
    const check = () => {
      signal.throwIfAborted();
      if (!current() || !this.dep.live(owner) || this.dep.stamp(owner) !== stamp) throw changed();
    };
    return (async () => {
      try {
        check();
        return await work({ signal, check });
      } finally {
        if (this.jobs.get(owner) === controller) this.jobs.delete(owner);
      }
    })();
  }

  private async refresh(owner: string, state: InvitationState, guard: Guard, previous?: Stored, calendarOnly = false) {
    const stamp = this.dep.stamp(owner);
    const bindings: Bindings = {};
    const read = async (kind: Kind, calendar?: CalendarEvidenceRequest) => {
      if (!stamp) return [];
      const binding = this.dep.source(owner, kind);
      if (!binding) return [];
      const check = () => {
        guard.check();
        if (this.dep.stamp(owner) !== stamp || !sameBinding(binding, this.dep.source(owner, kind))) throw changed();
      };
      try {
        check();
        const rows = await this.dep.read(owner, kind, { ...guard, check }, calendar);
        check();
        bindings[kind] = binding;
        return rows.filter(row => row.kind === kind);
      } catch {
        // An unavailable source leaves its part of the draft unresolved.
        // A changed owner, model or grant aborts the whole stale operation.
        check();
        return [];
      }
    };
    const now = this.now();
    if (state.view.status === 'held') return { state, bindings, stamp };
    const priorMail = previous?.bindings.mail;
    const sameMail = !!stamp && previous?.stamp === stamp && !!priorMail && !!state.intent.day &&
      previous.state.intent.day === state.intent.day && sameBinding(priorMail, this.dep.source(owner, 'mail'));
    const reuseMail = calendarOnly && sameMail;
    if (reuseMail) bindings.mail = priorMail;
    const samples = state.intent.wantsMail && !calendarOnly ? await read('mail') : [];
    const keepCancellation = sameMail && state.intent.wantsMail && !!state.facts.cancellations?.length;
    if (keepCancellation) bindings.mail = priorMail;
    // A meeting time relative to admission only exists once the reservation
    // has been read. Recompute the exact calendar interval from those facts.
    const fromMail = refreshInvitation(state, { samples, now, reuseMail, keepCancellation });
    const range = invitationCalendarRange(fromMail);
    let calendarCoverage: { from: number; until: number }[] | undefined;
    if (range) {
      const result: { coverage?: CalendarCoverage } = {};
      await read('calendar', { start: range.from, end: range.until, onCoverage: value => { result.coverage = value; } });
      const covered = result.coverage;
      if (bindings.calendar && covered && covered.start === range.from && covered.end === range.until &&
          covered.busy.every(slot => Number.isSafeInteger(slot.start) && Number.isSafeInteger(slot.end) &&
            slot.start >= covered.start && slot.end <= covered.end && slot.end > slot.start)) {
        calendarCoverage = [{ from: covered.start, until: covered.end }];
        samples.push(...calendarRows(covered));
      }
    }
    guard.check();
    for (const kind of kinds) {
      if (bindings[kind] && !sameBinding(bindings[kind], this.dep.source(owner, kind))) throw changed();
    }
    const refreshed = refreshInvitation(state, { samples, calendarCoverage, now, reuseMail, keepCancellation });
    if (!refreshed.facts.mail.length && !refreshed.facts.cancellations?.length) delete bindings.mail;
    if (!calendarCoverage) delete bindings.calendar;
    return { state: refreshed, bindings, stamp };
  }

  private resultDraft(owner: string, state: InvitationState) {
    const view = state.view;
    if (view.status !== 'review' || !view.body || !view.recipient || !view.meetingAt || view.meetingAt <= this.now()) return;
    const available = this.outgoing.view(owner).available;
    const kind = view.channel ?? (available.length === 1 ? available[0] : undefined);
    if (!kind) return;
    const draft: CompanionOutgoingDraft = kind === 'mail'
      ? { kind, to: outgoingEmail(state.intent.email) ?? '', subject: view.title, body: view.body }
      : { kind, to: '', body: view.body };
    const rules: LinkedOutgoingRules = {
      addressee: view.recipient, summary: view.summary,
      ...(kind === 'lark' && { requiresVerifiedRecipient: true }),
      ...(view.privacy.includes('omit_access_code') && { noEntryCode: true }),
    };
    return { draft, rules };
  }

  private publish(owner: string, candidate: Stored, previous?: Stored, requestId?: string, matterControl = false): PersonalInvitation {
    const view = candidate.state.view;
    const oldAnchor = previous?.outgoingAnchor;
    const status = oldAnchor && this.outgoing.linkedSubmission(owner, oldAnchor);
    const before = previous?.state.view;
    const same = before && invitationFingerprint(view) === invitationFingerprint(before);
    const next = this.resultDraft(owner, candidate.state);
    const previousDestination = previous?.outgoingDestination;
    const destination = next && { kind: next.draft.kind, name: view.recipient, email: candidate.state.intent.email };
    const sameDestination = !!destination && previousDestination?.kind === destination.kind &&
      previousDestination.name === destination.name && previousDestination.email === destination.email;
    const holding = before?.status !== view.status && (view.status === 'held' || before?.status === 'held');
    if (status && statusesWithUnknownResult.has(status) && !same && !holding) throw waiting();
    return this.transaction(() => {
      const recordTurn = () => {
        if (requestId) this.db.prepare('INSERT INTO pi_personal_invitation_turns (owner,request,invitation,at) VALUES (?,?,?,?)')
          .run(owner, requestId, view.id, this.now());
      };
      if (same && previous && status && status !== 'rejected') {
        recordTurn();
        return present(previous);
      }
      if (oldAnchor) this.outgoing.invalidateDraft(owner, oldAnchor);
      if (holding && status && status !== 'rejected') {
        const current = { ...candidate, outgoingAnchor: oldAnchor, correctionOf: previous?.correctionOf,
          outgoingDestination: previousDestination, submittedBase: previous?.submittedBase };
        this.store(owner, current);
        recordTurn();
        return present(current);
      }
      const correctionOf = !destination || sameDestination
        ? status === 'accepted' ? oldAnchor : previous?.correctionOf
        : undefined;
      const leavesCorrection = !!next && !!previous?.correctionOf && !sameDestination;
      const outgoingAnchor = next
        ? status === 'accepted' || leavesCorrection
          ? `${view.anchor}:${correctionOf ? 'correction' : 'draft'}:${view.version}` : oldAnchor ?? view.anchor
        : oldAnchor;
      if (leavesCorrection && oldAnchor && (!status || status === 'rejected')) this.outgoing.forgetLinkedDraft(owner, oldAnchor);
      const submittedBase = previous && correctionOf
        ? status === 'accepted' ? { state: previous.state, bindings: previous.bindings, stamp: previous.stamp,
          outgoingAnchor: oldAnchor, outgoingDestination: previousDestination } : previous.submittedBase
        : undefined;
      const current = { ...candidate, outgoingAnchor, correctionOf, submittedBase, outgoingDestination: destination ?? previousDestination };
      this.store(owner, current);
      if (next && outgoingAnchor) {
        // An approved resume may rebuild a local draft before its aggregate
        // pause record is released. Only this synchronous save can use it.
        const restoreKey = `${owner}\0${outgoingAnchor}`;
        if (matterControl) this.restoring.add(restoreKey);
        try {
          if (correctionOf && correctionOf !== outgoingAnchor)
            this.outgoing.prepareLinkedCorrection(owner, correctionOf, outgoingAnchor, next.draft, next.rules);
          else this.outgoing.prepareLinkedDraft(owner, outgoingAnchor, next.draft, next.rules);
        } finally {
          this.restoring.delete(restoreKey);
        }
      }
      recordTurn();
      return present(current);
    });
  }

  private recordedTurn(owner: string, requestId: string, expectedInvitationId?: string) {
    const priorRequest = this.db.prepare('SELECT invitation FROM pi_personal_invitation_turns WHERE owner=? AND request=?').get(owner, requestId);
    if (priorRequest) {
      const priorId = String(priorRequest.invitation);
      if (expectedInvitationId !== undefined && priorId !== expectedInvitationId) throw changed();
      return this.get(owner, priorId);
    }
  }

  /** No transcript enters this path. A model cannot choose a host id, version or approval. */
  async voiceTurn(owner: string, requestId: string, input: unknown, current: () => boolean,
    target?: { id: string; version: number }, callId?: string): Promise<PersonalInvitation | undefined> {
    if (!this.dep.live(owner) || !current() || !requestId || requestId.length > 180) throw changed();
    const now = this.now();
    const args = voiceInvitation(input, now);
    if (!args) throw invalid();
    if (args.op === 'create' && target) throw changed();
    const recorded = this.recordedTurn(owner, requestId, target?.id);
    if (recorded) return recorded;
    const active = this.currentTurns.get(owner);
    const recent = active && now - active.at <= recentTurn ? active : undefined;
    const binding = target ?? recent;
    const previous = args.op !== 'create' && binding ? this.required(owner, binding.id, binding.version) : undefined;
    if (args.op !== 'create' && !previous) throw changed();
    if (previous && this.dep.held?.(owner, previous.state.view.id)) return { ...present(previous), summary: paused().message };
    const declined = kinds.filter(kind => args[kind] === false);
    const privacyOnly = privacyOnlyVoiceUpdate(args);
    const state = applyVoiceInvitation(args, now, previous?.state.view.id ?? randomUUID(), previous?.state);
    if (!state) throw invalid();
    // An answer can complete the same authorized draft. A new recipient,
    // a withheld source or a pause never inherits that authority.
    const fromPending = args.op === 'update' && !args.delivery && !declined.length && recent?.sendWhenReady && recent.callId === callId &&
      previous?.state.view.id === recent.id && previous.state.view.version === recent.version &&
      fillsInvitationGaps(previous.state, state);
    const sendWhenReady = args.delivery === 'send' || !!fromPending;
    this.cancelAutomaticSend(owner);
    const token = Symbol();
    this.turnTokens.set(owner, token);
    return this.completeTurn(owner, requestId, current, token, now, state, previous, privacyOnly, declined, sendWhenReady, callId);
  }

  /** Called for direct owner turns only. An unrelated turn stays on the conversation path. */
  async actionTurn(owner: string, requestId: string, text: string, current: () => boolean = () => true,
    expectedInvitationId?: string): Promise<PersonalInvitation | undefined> {
    if (!this.dep.live(owner) || !current() || !requestId || requestId.length > 180 ||
        typeof text !== 'string' || text.length > 2000) return;
    if (expectedInvitationId !== undefined && (!invitationId.test(expectedInvitationId) || !this.raw(owner, expectedInvitationId)))
      throw changed();
    const recorded = this.recordedTurn(owner, requestId, expectedInvitationId);
    if (recorded) return recorded;
    const now = this.now();
    const intent = recognizeInvitation(text, now);
    if (expectedInvitationId !== undefined && intent) throw changed();
    const token = Symbol();
    this.turnTokens.set(owner, token);
    const active = this.currentTurns.get(owner);
    const dispatchConflict = outgoingDispatchConflict(text);
    if (dispatchConflict && active?.sendWhenReady) this.currentTurns.set(owner, { id: active.id, version: active.version, at: active.at });
    const inferred = active && now - active.at <= recentTurn ? active.id : undefined;
    const id = expectedInvitationId ?? inferred;
    const candidate = !intent && id && invitationId.test(id) ? this.currentItem(owner, id) : undefined;
    const repliesToCalendar = shortAvailability.test(text) && candidate?.state.view.issues.some(issue => issue.kind === 'missing_calendar');
    const declined = localSourceDeclines(text);
    const scopedDecline = declined.length > 0 && !differentMatter.test(text);
    const [openingPlace] = text.trim().split(/[，,。！？!?；;\n]/u, 1);
    const repliesWithPlace = candidate?.state.view.status === 'needs_input' && !differentMatter.test(text) &&
      invitationPlaces(openingPlace, true).length > 0;
    const previous = expectedInvitationId || localFollowup(text) || repliesToCalendar || repliesWithPlace || scopedDecline ? candidate : undefined;
    const privacyOnly = invitationPrivacyOnly(text);
    const revised = previous && reviseInvitation(previous.state, text, now);
    const sendNow = requestsInvitationSend(text);
    const fromPending = !dispatchConflict && active?.sendWhenReady && !active.callId && now - active.at <= recentTurn && previous?.state.view.id === active.id &&
      previous.state.view.status === 'needs_input' && revised?.view.recipient === previous.state.view.recipient &&
      revised?.view.channel === previous.state.view.channel && revised?.intent.email === previous.state.intent.email &&
      !/(?:别|不|取消|撤回|暂缓|草稿|先给我看).{0,7}(?:发|通知)|先给我看|草稿/u.test(text);
    const sendWhenReady = !!(sendNow || fromPending);
    if (previous && this.dep.held?.(owner, previous.state.view.id) &&
        (revised || reviseInvitation(resumeInvitation(previous.state, now), text, now)))
      return { ...present(previous), summary: paused().message };
    const state = intent ? buildInvitation(intent, { id: randomUUID(), samples: [], now }) : revised;
    if (!state) {
      // A location-first answer can leave an ambiguous clock. Keep the same
      // pending question available for the next, more specific answer.
      if (previous && repliesWithPlace && !this.dep.held?.(owner, previous.state.view.id)) return present(previous);
      this.forgetCurrent(owner);
      return;
    }
    return this.completeTurn(owner, requestId, current, token, now, state, previous, privacyOnly,
      scopedDecline ? declined : [], sendWhenReady);
  }

  private async completeTurn(owner: string, requestId: string, current: () => boolean, token: symbol, now: number,
    state: InvitationState, previous: Stored | undefined, privacyOnly: boolean, declined: Kind[], sendWhenReady: boolean, callId?: string) {
    if (previous && privacyOnly) {
      const status = previous.outgoingAnchor && this.outgoing.linkedSubmission(owner, previous.outgoingAnchor);
      if (status === 'accepted') return { ...present(previous), summary: '这份消息已提交。' };
      if (status && statusesWithUnknownResult.has(status)) return { ...present(previous), summary: waiting().message };
      if (previous.state.view.privacy.includes('omit_access_code')) return present(previous);
    }
    try {
      const result = await this.guard(owner, current, async guard => {
        const refreshed = previous && (state.view.status === 'held' || privacyOnly || declined.length)
          ? applyDeclines(previous, state, declined) : await this.refresh(owner, state, guard, previous);
        guard.check();
        const live = previous && this.required(owner, state.view.id, previous.state.view.version);
        if (live && this.dep.held?.(owner, state.view.id)) return { invitation: { ...present(live), summary: paused().message } };
        return { invitation: this.publish(owner, { ...refreshed, updated: now }, live, requestId) };
      });
      if (this.turnTokens.get(owner) === token) this.currentTurns.set(owner, {
        id: result.invitation.id, version: result.invitation.version, at: this.now(),
        ...(sendWhenReady && result.invitation.status === 'needs_input' && { sendWhenReady: true, callId }),
      });
      this.dep.changed();
      const anchor = result.invitation.outgoingAnchor ?? result.invitation.anchor;
      if (result.invitation.status === 'review' && sendWhenReady && this.dep.automatic?.(owner)) {
        const sendCurrent = () => current() && this.turnTokens.get(owner) === token && this.linkedCurrent(owner, anchor);
        const receipt = await this.outgoing.deliverPrepared?.(owner, sendCurrent, anchor);
        if (receipt) {
          this.dep.changed();
          return { ...result.invitation, summary: receipt };
        }
        this.dep.changed(); // A same-name choice may have become available.
      }
      return result.invitation;
    } catch (error) {
      if (previous && current() && this.dep.live(owner) && error instanceof Error && error.message === waiting().message)
        return { ...present(previous), summary: error.message };
      throw error;
    }
  }

  private currentItem(owner: string, id: string) {
    const stored = this.raw(owner, id);
    return stored && this.reconcileItem(owner, stored);
  }

  /** Host-only guard for the supplemental answer window, including latent delivery. */
  voiceScope(owner: string) {
    const active = this.currentTurns.get(owner);
    if (!active || this.now() - active.at > recentTurn) return;
    return sourceDigest(owner, active, this.raw(owner, active.id)?.state.view.version);
  }

  // Capture before inference. A replacement turn, even on the same card, owns
  // its own intent. Removing a latent send never aborts a newer job or receipt.
  captureVoiceWithdrawal(owner: string, callId: string, target?: { id: string; version: number }) {
    const active = this.currentTurns.get(owner);
    if (!callId || !active?.sendWhenReady || active.callId !== callId ||
        target && (target.id !== active.id || target.version !== active.version)) return;
    return () => {
      if (!this.dep.live(owner) || this.currentTurns.get(owner) !== active || this.now() - active.at > recentTurn) return;
      const view = this.raw(owner, active.id)?.state.view;
      if (view?.status !== 'needs_input' || view.version !== active.version) return;
      this.currentTurns.set(owner, { id: active.id, version: active.version, at: active.at });
    };
  }

  forgetCurrent(owner: string) {
    this.currentTurns.delete(owner);
    this.turnTokens.delete(owner);
  }

  cancelAutomaticSend(owner: string) {
    const active = this.currentTurns.get(owner);
    if (active?.sendWhenReady) this.currentTurns.set(owner, { id: active.id, version: active.version, at: active.at });
    this.turnTokens.delete(owner);
  }

  private async evidence(owner: string, item: Stored, key: string, guard: Guard): Promise<Reply> {
    const view = item.state.view;
    const row = view.evidence.find(evidence => evidence.key === key);
    const binding = row && item.bindings[row.kind];
    if (!row || !binding || this.dep.stamp(owner) !== item.stamp) throw changed();
    const check = () => {
      guard.check();
      if (!sameBinding(binding, this.dep.source(owner, row.kind))) throw changed();
    };
    check();
    const source = row.kind === 'mail'
      ? (await this.dep.read(owner, 'mail', { ...guard, check })).find(sample => sample.kind === 'mail' && sample.key === key)
      : { title: row.label, text: row.detail, at: row.at };
    check();
    this.required(owner, view.id, view.version);
    if (!source) throw changed();
    return { invitation: present(item), invitationSource: { key, label: source.title, text: source.text, at: source.at } };
  }

  async command(owner: string, command: InvitationCommand): Promise<Reply> {
    return this.applyCommand(owner, command);
  }

  private async applyCommand(owner: string, command: InvitationCommand, matterControl = false): Promise<Reply> {
    const item = this.required(owner, command.id, command.version);
    const now = this.now();
    if (command.op === 'invitationEvidence')
      return this.guard(owner, () => true, guard => this.evidence(owner, item, command.key, guard));
    if (!matterControl && this.dep.held?.(owner, command.id)) throw paused();
    const privacyOnly = command.op === 'invitationReply' && typeof command.text === 'string' && invitationPrivacyOnly(command.text);
    const declined = command.op === 'invitationReply' && typeof command.text === 'string' ? localSourceDeclines(command.text) : [];
    if (privacyOnly) {
      const status = item.outgoingAnchor && this.outgoing.linkedSubmission(owner, item.outgoingAnchor);
      if (status === 'accepted') return { invitation: { ...present(item), summary: '这份消息已提交。' } };
      if (status && statusesWithUnknownResult.has(status)) throw waiting();
      if (item.state.view.privacy.includes('omit_access_code')) return { invitation: present(item) };
    }
    const result = await this.guard(owner, () => true, async guard => {
      let state: InvitationState | undefined;
      switch (command.op) {
        case 'invitationReply':
          if (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 2000) throw invalid();
          state = reviseInvitation(item.state, command.text, now);
          break;
        case 'invitationHold':
          state = holdInvitation(item.state);
          break;
        case 'invitationResume':
          state = resumeInvitation(item.state, now);
          break;
        case 'invitationRestore':
          state = restoreInvitation(item.state, now);
          break;
        case 'invitationCalendar':
          if (!this.dep.stamp(owner) || !this.dep.source(owner, 'calendar') || !invitationCalendarRange(item.state))
            throw Error('日历不可用。');
          state = item.state;
          break;
      }
      if (!state) throw invalid();
      const candidate = command.op === 'invitationHold' || privacyOnly || declined.length ? applyDeclines(item, state, declined) :
        await this.refresh(owner, state, guard, item, command.op === 'invitationCalendar');
      guard.check();
      const live = this.required(owner, command.id, command.version);
      if (!matterControl && this.dep.held?.(owner, command.id)) throw paused();
      return { invitation: this.publish(owner, { ...candidate, updated: now }, live, undefined, matterControl) };
    });
    this.currentTurns.set(owner, { id: result.invitation.id, version: result.invitation.version, at: this.now() });
    this.dep.changed();
    return result;
  }

  async setHeld(owner: string, id: string, version: number, held: boolean) {
    const { invitation } = await this.applyCommand(owner, { op: held ? 'invitationHold' : 'invitationResume', id, version }, true);
    return invitation;
  }

  discardCorrection(owner: string, anchor: string, originalAnchor: string) {
    const id = linkedId.exec(anchor)?.[1];
    if (!id || !this.dep.live(owner) || this.dep.held?.(owner, id)) throw changed();
    const raw = this.raw(owner, id);
    if (!raw) throw changed();
    const current = this.reconcileItem(owner, raw);
    const base = current.submittedBase;
    if (anchor !== current.outgoingAnchor || !base || originalAnchor !== base.outgoingAnchor || originalAnchor !== current.correctionOf ||
        this.outgoing.linkedSubmission(owner, originalAnchor) !== 'accepted') throw changed();
    const state = { ...base.state, view: { ...base.state.view, version: current.state.view.version + 1 } };
    const now = this.now();
    this.store(owner, { ...base, state, updated: now });
    // The original submission is current again after the user discards a
    // correction. Keep its new version, never the correction's send intent.
    const active = this.currentTurns.get(owner);
    if (active?.id === id && active.version === current.state.view.version) {
      this.turnTokens.delete(owner);
      this.currentTurns.set(owner, { id, version: state.view.version, at: now });
    }
  }

  linkedCurrent(owner: string, anchor: string): boolean {
    const id = linkedId.exec(anchor)?.[1];
    if (!id || !this.dep.live(owner)) return false;
    const item = this.raw(owner, id);
    return !!item && anchor === item.outgoingAnchor && item.state.view.status === 'review' &&
      (this.restoring.has(`${owner}\0${anchor}`) || !this.dep.held?.(owner, id)) &&
      (item.state.view.meetingAt ?? 0) > this.now() && !this.permissionDrops(owner, item).length;
  }

  async beforeLinkedConfirm(owner: string, anchor: string): Promise<void> {
    const id = linkedId.exec(anchor)?.[1];
    if (!id || !this.linkedCurrent(owner, anchor)) throw changed();
    const item = this.raw(owner, id)!;
    if (!kinds.some(kind => item.bindings[kind])) return;
    await this.guard(owner, () => this.linkedCurrent(owner, anchor), async guard => {
      const refreshed = await this.refresh(owner, item.state, guard, item);
      guard.check();
      const current = this.required(owner, id, item.state.view.version);
      const bindingsSame = kinds.every(kind => sameBinding(current.bindings[kind], refreshed.bindings[kind]));
      if (!bindingsSame || invitationFingerprint(current.state.view) !== invitationFingerprint(refreshed.state.view)) {
        this.publish(owner, { ...refreshed, updated: this.now() }, current);
        this.dep.changed();
        throw changed();
      }
      return { invitation: current.state.view };
    });
  }

  invalidate() {
    for (const controller of this.jobs.values()) controller.abort(changed());
    this.jobs.clear();
    this.currentTurns.clear();
    this.turnTokens.clear();
  }

  clear(owner: string, range: ErasureRange = {}) {
    this.forgetCurrent(owner);
    this.jobs.get(owner)?.abort(changed());
    const since = range.since ?? 0;
    const until = range.until ?? Number.MAX_SAFE_INTEGER;
    this.transaction(() => {
      const selected = this.db.prepare('SELECT id,body FROM pi_personal_invitations WHERE owner=? AND at BETWEEN ? AND ?')
        .all(owner, since, until);
      for (const row of selected) {
        const item = JSON.parse(String(row.body)) as Stored;
        if (item.outgoingAnchor) this.outgoing.forgetLinkedDraft(owner, item.outgoingAnchor);
        this.db.prepare('DELETE FROM pi_personal_invitation_turns WHERE owner=? AND invitation=?').run(owner, row.id);
      }
      this.db.prepare('DELETE FROM pi_personal_invitations WHERE owner=? AND at BETWEEN ? AND ?').run(owner, since, until);
      this.db.prepare('DELETE FROM pi_personal_invitation_turns WHERE owner=? AND at BETWEEN ? AND ?').run(owner, since, until);
    });
  }
}
