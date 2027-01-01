import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CompanionPrefs, MatterWatch, WatchTarget } from './companion-contract';
import type { CompanionWatches } from './companion-watches';
import { dialogueDrafts } from './companion-outgoing-cards';
import type { CompanionOutgoingKind, CompanionOutgoingView, OutgoingInquiry } from './companion-outgoing-contract';
import { outgoingSentScope } from './companion-outgoing-contract';
import { compact, digest, omitted } from './companion-opportunities';
import { meetingDateMatches } from './companion-meeting';
import { watchedObjects } from './companion-source-access';
import { larkReplyAuthor } from './companion-sources-lark';
import { mailReplyAuthor } from './companion-sources-mac';
import { watchFacts, type MeetingRead } from './companion-watch-results';
import {
  isReplyInquiryAnchor, localClock, replyAppointment, replyDeadline, replyDelegation, replyInquiryAnchor,
  replyWatchAnchor, type ReplyAppointment,
} from './companion-reply-intent';
import type { Message } from './shared';

export type ReplySubmission = {
  anchor: string; at: number; kind: CompanionOutgoingKind; to: string; body: string;
  subject?: string; recipientLabel?: string; grantBinding: string; providerId?: string;
};
type Contact = { name: string; display: string; sender?: string };
type ReplyState = 'offer' | 'waiting' | 'received' | 'agreed' | 'reschedule' | 'paused' | 'expired' | 'stopped' | 'declined';
type ReplyEvidence = {
  key: string; at: number; quote: string; signature: string; state: 'received' | 'agreed' | 'reschedule';
  next?: { label: string; minute: number };
};

export interface ReplyWatchView {
  id: string;
  receiptId: string;
  version: number;
  title: string;
  recipient: string;
  kind: CompanionOutgoingKind;
  deadline?: number;
  state: ReplyState;
  reason?: string;
  quote?: string;
  appointment?: string;
  correction?: { time: string; cutoff?: { label: string; action: string; gap: number }; body: string };
  inquiryAnchor?: string;
  inquiryRevision?: string;
  oldDraftStopped?: true;
}

export type ReplyWatchCommand =
  | { op: 'replyWatch'; id: string; version: number; action: 'allow'; deadline: number }
  | { op: 'replyWatch'; id: string; version: number; action: 'decline' | 'stop' | 'renew' | 'resume' | 'skip' };

type Stored = {
  id: string; receiptId: string; version: number; at: number; originalAnchor: string;
  sourceAt: number; source: { kind: CompanionOutgoingKind; object: string; binding: string; epoch: number; peer?: string; provider?: string };
  title: string; recipient: string; subject?: string; appointment?: ReplyAppointment;
  deadline?: number; watchId?: string; status: 'offer' | 'following' | 'declined';
  evidence?: ReplyEvidence; seen?: string[]; skipped?: string; agreedAppointment?: ReplyAppointment; oldDraftStopped?: true;
};
type Options = {
  watches: CompanionWatches;
  automatic?: (owner: string) => boolean;
  prefs: (owner: string) => CompanionPrefs;
  binding: (owner: string, kind: CompanionOutgoingKind) => string;
  submission: (owner: string, id: string) => ReplySubmission | undefined;
  submissionAt?: (owner: string, anchor: string) => ReplySubmission | undefined;
  contact?: (owner: string, kind: CompanionOutgoingKind, to: string) => Contact | undefined;
  changed: (owner: string, watchId: string, scan: boolean) => void;
  invalidate: (owner: string, anchor: string) => unknown;
  invalidateAlternatives?: (owner: string, originalAnchor: string) => boolean;
};

const stale = () => Error('跟进已更新，请核对当前安排。');
const badScope = () => Error('跟进来源已变化，请重新核对。');
const invalidDeadline = () => Error('请选择活动前的跟进时间。');
const titleText = (s: string) => s.trim().replace(/[\r\n\t]+/gu, ' ').slice(0, 100);
const matchName = (name: string, query: string) => compact(name).replace(/[\s（）()]/gu, '') === compact(query).replace(/[\s（）()]/gu, '');
const exactReference = /^(?:对方|他|她|这次(?:邀约|邀请)?|这个(?:邀约|邀请)?|这条(?:消息|邀约|邀请)?|这封(?:邮件|信)?|这份(?:邀约|邀请))$/u;
const dateWords = /(?:(?:\d{4}[-/年])?\d{1,2}[-/月]\d{1,2}|(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天)/u;
const subjectText = (s: string) => compact(s.replace(/^(?:(?:re|答复|回复)\s*[:：]\s*)+/iu, ''));
const messageControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u;
const reschedule = /(?:最早|只能|改到|改成|改约|晚到|要到|才能到|才来|推到|调到|换到)/u;
const uncertain = /(?:可能|也许|大概|估计|差不多|左右|待定|再看|如果|要是|然后看|或者|要看|暂定|能否|可否|是否|不一定|未确认|不行|不能|无法|没法|取消|撤回|转发|替他说|上次|之前|原来|但(?:是|还)|除非|先问|得问|再确认|待确认)|[?？“”「」]/u;
const explicitAgreement = /^(?:好(?:的|啊|呀)?|可以|行|没问题|确认)(?:[，,。!！\s]|$)|(?:我(?:会|能)|准时|一定)(?:在|到|见面|赴约)/u;

function repeatsVenueAndTime(text: string, place: string, time: string) {
  const claim = compact(text).replace(/\s+/gu, '');
  const details = time + compact(place).replace(/\s+/gu, '');
  return [details, time + '在' + details.slice(time.length)].some(facts => {
    const at = claim.indexOf(facts);
    return at >= 0 && /^(?:集合|碰面|见面|会合|见)[!,。！]*$/u.test(claim.slice(at + facts.length));
  });
}

function evidenceFor(stored: Stored, read: MeetingRead, prefs: CompanionPrefs, now: number) {
  const related: ReplyEvidence[] = [];
  for (const { sample } of watchFacts(read.samples ?? [], read.target, stored.sourceAt, now, prefs)) {
    const lark = sample.kind === 'lark';
    const author = lark ? larkReplyAuthor(sample) : mailReplyAuthor(sample);
    if (!author || !author.direct || author.object !== stored.source.object || sample.at <= stored.sourceAt ||
        (stored.source.peer && author.sender !== stored.source.peer)) continue;
    if (!lark && (!stored.subject || !/^\s*(?:re|答复|回复)\s*[:：]/iu.test(sample.title) ||
        subjectText(sample.title) !== subjectText(stored.subject))) continue;
    const quote = author.body.split(/^\s*(?:>|On .+ wrote:|[-—\s]*(?:original message|forwarded message|原始邮件|转发邮件|原邮件)|(?:from|发件人)\s*[:：])/imu, 1)[0].trim();
    if (!quote || quote.length > 1200 || messageControl.test(quote) || omitted(prefs, quote) ||
        /^(?:转发|原文|引用|FW\s*:|FWD\s*:)/iu.test(quote)) continue;
    const thread = lark ? larkReplyAuthor(sample) : undefined;
    const exact = !!stored.source.provider && (thread?.replyTo === stored.source.provider || thread?.threadRoot === stored.source.provider);
    const appointment = stored.appointment;
    const [slot, another] = localClock(quote);
    const coherent = !!appointment && meetingDateMatches(quote, appointment.day, sample.at);
    const scope = coherent && dateWords.test(quote) && compact(quote).includes(compact(appointment.place));
    if (!exact && !scope) continue;
    let state: ReplyEvidence['state'] = 'received';
    let next: ReplyEvidence['next'];
    const prose = quote.replace(/^没问题(?=[，,。!！\s]|$)/u, '好');
    // Exact thread proves relevance, but an agreement still has to repeat the
    // date, time and place. Acknowledgement cannot close the appointment.
    if (scope && slot && !another && slot.minute === appointment.minute && !uncertain.test(prose) &&
        !reschedule.test(prose) && explicitAgreement.test(prose) && repeatsVenueAndTime(prose, appointment.place, slot.label)) {
      state = 'agreed';
    } else if (appointment && coherent && slot && !another && slot.minute !== appointment.minute &&
        !uncertain.test(prose) && reschedule.test(prose)) {
      state = 'reschedule'; next = slot;
    }
    related.push({ key: sample.key, at: sample.at, quote, state, next,
      signature: digest(state, state === 'reschedule' ? next?.minute : compact(quote)) });
  }
  const [latest, second] = related.sort((a, b) => b.at - a.at);
  if (latest && second?.at === latest.at && latest.signature !== second.signature) return undefined;
  return latest;
}

export class CompanionReplyWatches {
  constructor(private readonly db: DatabaseSync, private readonly opt: Options, private readonly now = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_reply_watches(
      owner TEXT NOT NULL, id TEXT NOT NULL, receipt TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(owner,id), UNIQUE(owner,receipt)
    ) STRICT`);
  }

  private rows(owner: string) {
    return this.db.prepare('SELECT data FROM pi_companion_reply_watches WHERE owner=? ORDER BY rowid DESC')
      .all(owner).map(row => JSON.parse(String(row.data)) as Stored);
  }

  private save(owner: string, stored: Stored) {
    stored.version++;
    this.db.prepare('UPDATE pi_companion_reply_watches SET data=? WHERE owner=? AND id=?')
      .run(JSON.stringify(stored), owner, stored.id);
  }

  private atomic<T>(operation: () => T) {
    this.db.exec('SAVEPOINT personal_reply_watch');
    try {
      const result = operation();
      this.db.exec('RELEASE personal_reply_watch');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO personal_reply_watch; RELEASE personal_reply_watch');
      throw error;
    }
  }

  private verifiedSource(owner: string, s: ReplySubmission) {
    const grant = this.opt.prefs(owner).grants[s.kind];
    if (s.grantBinding !== this.opt.binding(owner, s.kind)) return;
    const objects = watchedObjects(s.kind, grant);
    // A grant for Sent is suitable only for a receipt check, not inbox reads.
    const object = s.kind === 'lark' ? objects.find(value => value === s.to)
      : objects.find(value => !outgoingSentScope(value));
    if (!object) return;
    const contact = this.opt.contact?.(owner, s.kind, s.to);
    if (s.kind === 'lark' && !contact?.sender) return;
    return { contact, source: {
      kind: s.kind, object, binding: s.grantBinding, epoch: grant.updatedAt,
      peer: s.kind === 'mail' ? s.to : contact?.sender, provider: s.providerId,
    } };
  }

  private authorized(owner: string, row: Stored) {
    const sent = this.opt.submission(owner, row.receiptId);
    const grant = this.opt.prefs(owner).grants[row.source.kind];
    if (!sent || row.originalAnchor !== sent.anchor || row.source.kind !== sent.kind ||
        row.source.binding !== sent.grantBinding || row.source.binding !== this.opt.binding(owner, sent.kind) ||
        row.source.provider !== sent.providerId || row.source.epoch !== grant.updatedAt ||
        !watchedObjects(sent.kind, grant).includes(row.source.object)) return false;
    if (sent.kind === 'mail') return row.source.peer === sent.to;
    const currentPeer = this.opt.contact?.(owner, 'lark', sent.to)?.sender;
    return row.source.object === sent.to && (!currentPeer || currentPeer === row.source.peer);
  }

  offer(owner: string, text: string, messages: readonly Message[], outgoing: CompanionOutgoingView, receiptId?: string) {
    const intent = replyDelegation(text);
    if (!intent) return false;
    return this.offerScope(owner, {reference:exactReference.test(intent.reference) ? null : intent.reference,
      deadline:replyDeadline(intent.ending,this.now())}, messages, outgoing, receiptId);
  }

  offerScope(owner:string, scope:{reference:string|null;deadline?:number}, messages:readonly Message[], outgoing:CompanionOutgoingView, receiptId?:string) {
    const {reference,deadline} = scope;
    if (deadline!==undefined && (!Number.isSafeInteger(deadline) || deadline<=this.now())) return false;
    const card = receiptId ? undefined : dialogueDrafts(messages, outgoing).active;
    const id = receiptId ?? card?.receipt?.id;
    const sent = id && this.opt.submission(owner, id);
    if (!id || !sent || isReplyInquiryAnchor(sent.anchor) || (card && sent.anchor !== card.id) ||
        omitted(this.opt.prefs(owner), sent.body) || !sent.body.trim()) return false;
    const verified = this.verifiedSource(owner, sent);
    if (!verified) return false;
    const { contact, source } = verified;
    const labels = [contact?.name, contact?.display, sent.recipientLabel, card?.addressee, sent.kind === 'mail' ? sent.to : undefined];
    if (reference!==null && !labels.some(label => label && matchName(label, reference))) return false;
    const appointment = replyAppointment(sent.body, sent.at);
    if (!appointment && !/邀约|邀请|约你|约[你您]|见面|碰面|一起/u.test((sent.subject ?? '') + sent.body)) return false;
    if (appointment && this.appointmentEnds(appointment) <= this.now()) return false;
    const row = this.rows(owner).find(item => item.receiptId === id);
    if (row) {
      if (row.status !== 'offer') return false;
      if (row.deadline !== deadline) { row.deadline = deadline; this.save(owner, row); }
      this.startDelegatedFollowUp(owner, row, deadline);
      return true;
    }
    const candidate: Stored = {
      id: randomUUID(), receiptId: id, version: 1, at: this.now(), originalAnchor: sent.anchor,
      sourceAt: sent.at, source, status: 'offer', subject: sent.subject, appointment, deadline,
      title: titleText(sent.subject || (appointment ? `${appointment.dayLabel} ${appointment.place}` : '这次邀约')),
      recipient: titleText(contact?.display || sent.recipientLabel || (sent.kind === 'mail' ? sent.to : '飞书单聊')),
    };
    this.db.prepare('INSERT INTO pi_companion_reply_watches VALUES (?,?,?,?)')
      .run(owner, candidate.id, id, JSON.stringify(candidate));
    this.startDelegatedFollowUp(owner, candidate, deadline);
    return true;
  }

  private startDelegatedFollowUp(owner: string, row: Stored, deadline?: number) {
    if (deadline === undefined || !this.opt.automatic?.(owner) ||
        (row.appointment && deadline > this.appointmentEnds(row.appointment)) || !this.authorized(owner, row)) return;
    this.command(owner, { op: 'replyWatch', id: row.id, version: row.version, action: 'allow', deadline });
  }

  delegationStarted(owner: string, messages: readonly Message[], outgoing: CompanionOutgoingView, receiptId?: string) {
    const id = receiptId ?? dialogueDrafts(messages, outgoing).active?.receipt?.id;
    return this.rows(owner).some(row => row.receiptId === id && row.status === 'following');
  }

  private appointmentEnds(appointment: ReplyAppointment) {
    const day = new Date(appointment.day + 'T00:00:00');
    const minute = appointment.cutoff?.minute ?? appointment.minute;
    day.setHours(Math.floor(minute / 60), minute % 60);
    return day.getTime();
  }

  private watch(owner: string, row: Stored) {
    return row.watchId && this.opt.watches.list(owner).find(item => item.id === row.watchId) || undefined;
  }

  owns(owner: string, watchId: string) {
    return this.rows(owner).some(row => row.watchId === watchId);
  }

  linked(owner: string, originalAnchor: string) {
    return this.rows(owner).flatMap(row => row.originalAnchor === originalAnchor && row.watchId && this.watch(owner, row)
      ? [{ watchId: row.watchId, anchor: replyInquiryAnchor(row.id) }] : []);
  }

  forWatch(owner: string, watchId: string) {
    return this.rows(owner).find(row => row.watchId === watchId)?.originalAnchor;
  }

  resumeAuthorized(owner: string, watchId: string) {
    const row = this.rows(owner).find(item => item.watchId === watchId);
    return !row || this.authorized(owner, row);
  }

  canRead(owner: string, watch: MatterWatch) {
    const row = this.rows(owner).find(item => item.watchId === watch.id);
    return !!row && this.opt.watches.current(owner, watch) && this.authorized(owner, row);
  }

  command(owner: string, c: ReplyWatchCommand) {
    const row = this.rows(owner).find(item => item.id === c.id);
    if (!row || row.version !== c.version) throw stale();
    const watch = this.watch(owner, row);
    this.atomic(() => {
      switch (c.action) {
        case 'allow': {
          if (row.status !== 'offer' || !this.authorized(owner, row)) throw badScope();
          const latest = row.appointment && this.appointmentEnds(row.appointment);
          if (!Number.isSafeInteger(c.deadline) || c.deadline <= this.now() ||
              (latest !== undefined && c.deadline > latest)) throw invalidDeadline();
          const target: WatchTarget = { kind: row.source.kind, object: row.source.object };
          const item = this.opt.watches.act(owner, { op: 'watchCreate', anchor: replyWatchAnchor(row.id + '_' + row.version),
            title: row.title, deadline: c.deadline, targets: [target] });
          row.status = 'following'; row.deadline = c.deadline; row.watchId = item.id;
          break;
        }
        case 'decline':
          if (row.status !== 'offer') throw stale();
          row.status = 'declined';
          break;
        case 'stop':
          if (!watch || !['active', 'paused'].includes(watch.state)) throw stale();
          this.opt.watches.act(owner, { op: 'watchUpdate', id: watch.id, version: watch.version, action: 'stop' });
          this.retire(owner, row);
          break;
        case 'resume':
          if (!watch || watch.state !== 'paused' || !this.authorized(owner, row)) throw badScope();
          this.opt.watches.act(owner, { op: 'watchUpdate', id: watch.id, version: watch.version, action: 'resume' });
          break;
        case 'skip':
          if (!watch || !this.canRead(owner, watch) || row.evidence?.state !== 'reschedule') throw stale();
          row.skipped = row.evidence.signature;
          this.retire(owner, row);
          break;
        case 'renew':
          if (!watch || !['expired', 'stopped'].includes(watch.state) || !this.authorized(owner, row)) throw badScope();
          row.status = 'offer'; row.deadline = undefined; row.watchId = undefined; row.evidence = undefined;
          break;
        default: throw stale();
      }
      this.save(owner, row);
    });
    if (row.watchId && c.action !== 'decline') this.opt.changed(owner, row.watchId, c.action === 'allow' || c.action === 'resume');
  }

  private retire(owner: string, row: Stored) {
    this.opt.invalidate(owner, replyInquiryAnchor(row.id));
  }

  scan(owner: string, watch: MatterWatch, reads: MeetingRead[], prefs: CompanionPrefs) {
    const row = this.rows(owner).find(item => item.watchId === watch.id);
    if (!row || !this.opt.watches.current(owner, watch) || !this.authorized(owner, row)) return false;
    const read = reads.find(({ target }) => target.kind === row.source.kind && target.object === row.source.object);
    if (!read?.samples) return false;
    // Only a correction with a confirmed submission can supersede the time
    // of the initial invitation. A draft or a queued send leaves it intact.
    const correction = this.opt.submissionAt?.(owner, replyInquiryAnchor(row.id));
    let current = row;
    if (correction && correction.grantBinding === row.source.binding && correction.kind === row.source.kind &&
        correction.to === (correction.kind === 'lark' ? row.source.object : row.source.peer)) {
      current = { ...row, sourceAt: correction.at, subject: correction.subject,
        source: { ...row.source, provider: correction.providerId }, appointment: replyAppointment(correction.body, correction.at) };
    }
    const result = evidenceFor(current, read, prefs, this.now());
    if (!result || (row.evidence && result.at < row.evidence.at)) return false;
    if (row.evidence?.signature === result.signature) return true;
    if (row.seen?.includes(result.signature)) return false;
    this.atomic(() => {
      this.retire(owner, row);
      if (result.state === 'reschedule' && this.opt.invalidateAlternatives?.(owner, row.originalAnchor)) row.oldDraftStopped = true;
      row.evidence = result;
      row.seen = [...row.seen ?? [], result.signature].slice(-24);
      if (result.state === 'agreed') {
        row.agreedAppointment = current.appointment;
        this.opt.watches.act(owner, { op: 'watchUpdate', id: watch.id, version: watch.version, action: 'handled' });
      }
      this.save(owner, row);
    });
    // An updated basis may be displayed, but the current pre-flight check must
    // fail. The user sees the new evidence before another review.
    return false;
  }

  watchId(owner: string, anchor: string) {
    return this.rows(owner).find(row => replyInquiryAnchor(row.id) === anchor)?.watchId;
  }

  inquiry(owner: string, anchor: string): OutgoingInquiry | undefined {
    const row = this.rows(owner).find(item => replyInquiryAnchor(item.id) === anchor);
    const watch = row && this.watch(owner, row);
    const sent = row && this.opt.submission(owner, row.receiptId);
    if (!row || !watch || !sent || !this.authorized(owner, row)) return;
    const evidence = row.evidence;
    const canAsk = evidence?.state === 'reschedule' && !!evidence.next && !!row.appointment &&
      row.skipped !== evidence.signature && this.opt.watches.current(owner, watch);
    const grant = this.opt.prefs(owner).grants[row.source.kind];
    return {
      at: row.at, revision: row.version + '.' + watch.version, expires: watch.deadline, canAsk,
      addressee: row.recipient, subject: row.subject,
      target: { kind: row.source.kind, to: sent.to, binding: row.source.binding, revision: grant.updatedAt, direct: true },
      privateTerms: [], privateQuotes: evidence ? [evidence.quote] : [],
    };
  }

  view(owner: string): ReplyWatchView[] {
    return this.rows(owner).flatMap(row => {
      const watch = this.watch(owner, row);
      if (row.status === 'following' && !watch) return [];
      if (row.status === 'offer' && !this.authorized(owner, row)) return [];
      const authorized = this.authorized(owner, row);
      let state: ReplyState = row.status === 'following' ? row.evidence?.state ?? 'waiting' : row.status;
      if (state === 'reschedule' && row.skipped === row.evidence?.signature) state = 'received';
      if (watch?.state === 'paused') state = 'paused';
      if (watch?.state === 'expired') state = 'expired';
      if (watch?.state === 'stopped') state = 'stopped';
      if (!authorized && watch?.state === 'active') state = 'paused';
      const item: ReplyWatchView = {
        id: row.id, receiptId: row.receiptId, version: row.version, title: row.title, recipient: row.recipient,
        kind: row.source.kind, deadline: row.deadline, state, reason: state === 'paused' ? watch?.reason ?? '跟进来源已变化' : undefined,
        ...(authorized && row.evidence && watch?.state !== 'stopped' && watch?.state !== 'expired' && { quote: row.evidence.quote }),
      };
      const appointment = row.appointment;
      if (row.agreedAppointment && state === 'agreed') {
        const { dayLabel, when, place } = row.agreedAppointment;
        item.appointment = [dayLabel, when, place].join(' ');
      }
      if (watch) item.inquiryAnchor = replyInquiryAnchor(row.id);
      if (authorized && state === 'reschedule' && row.oldDraftStopped) item.oldDraftStopped = true;
      const next = row.evidence?.next;
      if (state === 'reschedule' && appointment && next && watch) {
        const { cutoff } = appointment;
        item.inquiryRevision = row.version + '.' + watch.version;
        item.correction = {
          time: next.label,
          cutoff: cutoff && { label: cutoff.label, action: cutoff.action, gap: cutoff.minute - next.minute },
          body: `那就 ${appointment.dayLabel} ${next.label} ${appointment.place}见？`,
        };
      }
      return [item];
    });
  }

  clear(owner: string, range?: { since?: number; until?: number }) {
    const since = range?.since ?? 0, until = range?.until ?? Number.MAX_SAFE_INTEGER;
    for (const row of this.rows(owner)) {
      if (row.at >= since && row.at <= until || row.sourceAt >= since && row.sourceAt <= until ||
          row.evidence && row.evidence.at >= since && row.evidence.at <= until) {
        if (row.watchId) {
          this.opt.watches.remove(owner, row.watchId);
          this.opt.changed(owner, row.watchId, false);
        }
        this.retire(owner, row);
        this.db.prepare('DELETE FROM pi_companion_reply_watches WHERE owner=? AND id=?').run(owner, row.id);
      }
    }
  }
}
