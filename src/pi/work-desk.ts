import {createHash} from 'node:crypto';
import {voiceTurnId, voicePrefix} from './personal-voice-contract';
import type {Message} from './shared';
import type {WorkDeskInput, WorkDeskReply, WorkDeskAction, WorkDeskInputHandler} from './work-desk-contract';
import type {WorkLookup} from './work-lookup';
import type {WorkQuote} from './work-quote';
import type {QuoteWatch} from './quote-watch';

function complete(reply: WorkDeskReply) {
  if (reply.kind === 'lookup') return ['result','missing','watchResult','expired'].includes(reply.row.card.state);
  return !['working','choose','paused','route','cancelled'].includes(reply.row.card.state);
}

// Projection is deliberately separate from Pi's message store. No local consent,
// calculation input or card token is appended to a model's history.
export function deskTimeline(owner: string, messages: Message[], replies: WorkDeskReply[], speech = false): Message[] {
  const additions: Message[] = [];
  const seen = new Set<string>();
  for (const reply of replies) {
    const {request, at, text, summary} = reply.row;
    if (owner !== reply.row.owner || !request || seen.has(request) || !Number.isFinite(at)) continue;
    seen.add(request);
    const id = 'desk-' + createHash('sha256').update(JSON.stringify([owner,request])).digest('hex');
    const voice = voiceTurnId(request);
    additions.push({id: id + '-user', at, role: 'user', text: (voice ? voicePrefix : '') + text,
      ...(voice && {voiceInput:true as const}),
      ...(speech && voice && {personalTurn:{kind:'user' as const,requestId:request}})});
    additions.push({id, at, role:'assistant', text: summary,
      ...(speech ? (complete(reply) ? {finalAnswer:true as const} : {}) : {workDesk:reply})});
  }
  if (!additions.length) return messages;
  // Preserve host order even when tool receipts use a different clock.
  additions.sort((a, b) => a.at - b.at);
  let i = 0;
  const result: Message[] = [];
  for (const message of messages) {
    while (i < additions.length && additions[i].at < message.at) result.push(additions[i++]);
    result.push(message);
  }
  return result.concat(additions.slice(i));
}

export class WorkDesk implements WorkDeskInputHandler {
  constructor(
    private readonly current: (owner: string) => boolean,
    readonly lookup: WorkLookup,
    private readonly quote: WorkQuote,
    private readonly watch: QuoteWatch,
    private readonly hasReference: (owner: string, request: string) => boolean,
  ) {}

  input(turn: WorkDeskInput) {
    if (!this.current(turn.owner) || this.hasReference(turn.owner, turn.request)) return false;
    return this.lookup.input(turn) || this.quote.input(turn);
  }

  project(owner: string, messages: Message[], speech = false) {
    if (!this.current(owner)) return messages;
    const replies: WorkDeskReply[] = [
      ...this.lookup.rows(owner).map(row => ({kind:'lookup' as const, row})),
      ...this.quote.rows(owner).map(row => ({kind:'quote' as const, row,
        watch: speech ? undefined : this.watch.card(owner, row.request)})),
    ];
    return deskTimeline(owner, messages, replies, speech);
  }

  async act(input: WorkDeskAction) {
    if (!input || typeof input !== 'object' || typeof input.owner !== 'string' ||
        typeof input.request !== 'string' || !input.request || input.request.length > 180 ||
        !this.current(input.owner) || !input.action || typeof input.action !== 'object')
      throw Error('操作已失效');
    const {owner, request} = input;
    switch (input.kind) {
      case 'lookup': return this.lookup.act(owner, request, input.action);
      case 'quote': return this.quote.act(owner, request, input.action);
      case 'watch': return this.watch.act(owner, request, input.action);
      default: throw Error('操作已失效');
    }
  }

  tick(owner: string, recovery?: 'startup'|'resume') {
    if (!this.current(owner)) return;
    this.quote.tick(owner);
    this.watch.tick(owner, recovery);
  }

  pauseWindow(owner: string) { this.quote.pauseWindow(owner); }
  refreshWindow(owner: string, verification: string) { this.quote.refreshWindow(owner, verification); }
  invalidateSources(owner: string, kind: 'files' | 'model', previousFolder?: string) {
    this.quote.invalidate(owner, kind);
    if (kind === 'files' && previousFolder) this.watch.invalidate(owner, previousFolder);
  }
  clear(owner: string) {
    this.lookup.clear(owner);
    this.watch.clear(owner);
    this.quote.clear(owner);
  }
  close() {
    this.lookup.close();
    this.quote.close();
    this.watch.close();
  }
}
