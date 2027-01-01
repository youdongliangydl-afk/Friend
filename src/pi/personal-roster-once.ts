import { randomUUID } from 'node:crypto';
import type { SourceSample } from './companion-contract';
import { compact, digest } from './companion-opportunities';
import { fileCurrent } from './companion-sources-local';
import { incomingLarkMessages, larkReplyAuthor } from './companion-sources-lark';
import { buildRosterDraft, rosterFromEvidence, selectRosterDraft, type PastedRosterReply, type RosterDecision, type RosterDraft } from './companion-roster-draft';
import type { WatchFact } from './companion-watch-results';

export type RosterOnceView = { id: string; version: number; at: number; expires: number; roster: RosterDraft };
type Inputs = {
  current: () => boolean;
  samples?: readonly SourceSample[];
  evidenceCurrent?: () => boolean;
  usableUntil?: number;
};
type Saved = { owner: string; requestId: string; inputHash: string; view: RosterOnceView; valid: () => boolean };
type Section = { kind: 'roster' | 'venue' | 'reply'; topic?: string; lines: string[] };

const retention = 7 * 86_400_000;
const changed = () => Error('名单已更新，请重新预览。');

function parseTurn(text: string) {
  if (typeof text !== 'string' || text.length > 8000) return;
  const [request, ...lines] = text.normalize('NFC').trim().split(/\r?\n/u);
  const directive = request.replace(/^【语音转写】/u, '').trim();
  if (!/^(?:请你?|帮我|麻烦你?|替我|给我|先|这次|现在|把|按|用|整理|准备|做|核对|列出)/u.test(directive) ||
      !/(?:整理|准备|做|核对|列出)[^。！？!?]{0,100}(?:报名表|名单)|(?:报名表|名单)[^。！？!?]{0,100}(?:整理|准备|核对)/u.test(directive) ||
      /假如|如果|例如|比如|能否|是否|怎么|如何|要不要|会不会|为什么|有什么用|是什么意思|[?？“”「」]|吗[。！!]?$|持续|一直|定期|长期|每天|每周|(?:不要|别|不用|不必)(?:再)?(?:整理|准备|做|核对|列出)|(?:并|再|然后)(?:把[^，,。]{0,24})?(?:发给|发送|通知|联系)|发布名单|提交名单/u.test(directive)) return;
  return { directive, lines };
}

function sectionsFor(lines: readonly string[]) {
  let active: Section | undefined;
  const result: Section[] = [];
  for (const line of lines) {
    const heading = line.trim().replace(/^#{1,6}\s+|^【|】$/gu, '');
    const match = /^(?:(.{2,60}?)[\s·-]*)?(报名表|报名名单|场地说明|场地|群内回复|群回复|退出回复)(?:[：:]\s*(.{0,80}))?$/u.exec(heading);
    if (!match) {
      active?.lines.push(line);
      continue;
    }
    const [, prefix, label, suffix] = match;
    const kind = label.startsWith('报名') ? 'roster' : label.startsWith('场地') ? 'venue' : 'reply';
    const inlineVenue = kind === 'venue' && suffix && /\d/u.test(suffix) ? suffix : undefined;
    active = { kind, topic: (prefix || !inlineVenue && suffix || '').trim() || undefined,
      lines: inlineVenue ? [/^(?:有|最多)/u.test(inlineVenue) ? '场地' + inlineVenue :
        /^\d/u.test(inlineVenue) ? '场地：' + inlineVenue : inlineVenue] : [] };
    result.push(active);
  }
  return result;
}

function pastedFacts(lines: readonly string[], request: string, requestId: string, at: number) {
  const sections = sectionsFor(lines);
  const lists = sections.filter(section => section.kind === 'roster');
  const group = sections.filter(section => section.kind === 'reply');
  const sources: WatchFact[] = [];
  const replies: PastedRosterReply[] = [];
  if (lists.length > 1 || group.length > 1) return { sources, replies };
  const topic = lists[0]?.topic;
  if (topic && compact(request).includes(compact(topic))) {
    sources.push({ reply: false, sample: { kind: 'files', title: topic + '报名表', key: digest(requestId, 'roster'),
      text: lists[0].lines.join('\n').trim(), at } });
  }
  for (const section of sections.filter(section => section.kind === 'venue')) {
    const subject = section.topic ?? topic;
    if (subject && compact(request).includes(compact(subject))) sources.push({ reply: false, sample: {
      kind: 'files', title: subject + '场地说明', key: digest(requestId, 'venue', subject),
      text: section.lines.join('\n').trim(), at,
    } });
  }
  for (const line of group[0]?.lines ?? []) {
    const entry = /^(?:[-*]\s+)?([\p{L}\p{M}][\p{L}\p{M} .·'’-]{0,49})\s*[：:]\s*(.{1,240})$/u.exec(line.trim());
    if (entry) replies.push({ name: entry[1].trim(), quote: entry[2].trim(), topic: group[0].topic, source: '手贴回复' });
  }
  return { sources, replies };
}

function sourceFacts(samples: readonly SourceSample[], at: number): WatchFact[] {
  return samples.flatMap<WatchFact>(sample => {
    if (!['files', 'lark', 'browser'].includes(sample.kind) || (sample.validUntil ?? Infinity) <= at || !sample.text.trim()) return [];
    if (sample.kind === 'lark' && larkReplyAuthor(sample)) return [{ sample, reply: true }];
    const replies = sample.kind === 'lark' ? incomingLarkMessages(sample).filter(reply => sample.text.includes(reply.text)) : [];
    return replies.length ? replies.map(sample => ({ sample, reply: true })) : [{ sample, reply: false }];
  });
}

/** Local one-turn draft. The caller may supply only samples already selected
 * for this turn. This class has no connector, scheduler, filesystem writer or model. */
export class PersonalRosterOnce {
  private readonly rows = new Map<string, Saved>();

  constructor(private readonly now = Date.now) {}

  turn(owner: string, requestId: string, text: string, input: Inputs): RosterOnceView | undefined {
    const turn = parseTurn(text);
    if (!turn) return;
    return this.prepare(owner,requestId,text,input,turn);
  }

  voiceTurn(owner:string, requestId:string, topic:string, text:string, input: Inputs) {
    // Only the original evidence is eligible. Never treat generated parameters
    // as a table, receipt, reply or authoritative list of people.
    const lines=text.normalize('NFC').trim().split(/\r?\n/u).slice(1);
    return this.prepare(owner,requestId,text,input,{directive:topic,lines},true);
  }

  private prepare(owner:string,requestId:string,text:string,input:Inputs,
    turn:{directive:string;lines:string[]},voice=false) {
    if (!owner || !requestId || requestId.length > 180 || !input.current()) return;
    const at = this.now();
    const samples = input.samples ?? [];
    if (samples.length > 8) return;
    const valid = input.samples ? () => input.evidenceCurrent?.() !== false &&
      samples.every(sample => (sample.validUntil ?? Infinity) > this.now() && fileCurrent(sample)?.() !== false) : () => true;
    if (!valid()) return;
    const inputHash = digest(voice,turn.directive,text, samples.map(({ kind, key, title, text }) => [kind, key, title, text]));
    const prior = this.list(owner).find(item => this.rows.get(item.id)?.requestId === requestId);
    if (prior) {
      if (this.rows.get(prior.id)?.inputHash !== inputHash) throw changed();
      return prior;
    }
    const pasted = pastedFacts(turn.lines, turn.directive, requestId, at);
    const facts = [...pasted.sources, ...sourceFacts(samples, at)];
    const roster = voice ? rosterFromEvidence(turn.directive, facts, at, pasted.replies, true)
      : buildRosterDraft(turn.directive, facts, at, pasted.replies, true);
    if (!roster || !input.current() || !valid()) return;
    const expires = Math.min(at + retention, input.usableUntil ?? Infinity,
      ...samples.map(sample => sample.validUntil ?? Infinity));
    if (expires <= at) return;
    const view = { id: randomUUID(), version: 1, at, expires, roster };
    this.rows.set(view.id, { owner, requestId, inputHash, view, valid });
    return view;
  }

  list(owner: string): RosterOnceView[] {
    const result: RosterOnceView[] = [];
    for (const [id, entry] of this.rows) {
      if (entry.view.expires <= this.now() || !entry.valid()) this.rows.delete(id);
      else if (entry.owner === owner) result.push(entry.view);
    }
    return result;
  }

  decide(owner: string, id: string, version: number, decision: RosterDecision): RosterOnceView {
    const row = this.rows.get(id);
    if (!row || row.owner !== owner || row.view.version !== version) throw changed();
    if (!this.list(owner).includes(row.view)) throw changed();
    const roster = selectRosterDraft(row.view.roster, decision);
    row.view = { ...row.view, version: version + 1, roster };
    return row.view;
  }

  clear(owner: string) {
    for (const [id, row] of this.rows) if (row.owner === owner) this.rows.delete(id);
  }
}
