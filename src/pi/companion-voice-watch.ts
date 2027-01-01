import { randomUUID } from 'node:crypto';
import { validWatchCondition } from './companion-watch-rules';
import { goalDateField } from './renderer/goal-proposal';
import { meetingDraft, type MeetingDraft } from './renderer/personal-meeting-draft';
import type { WatchRequest } from './renderer/personal-watch';

type Fields = Record<string,unknown>;
const invalid = () => Error('请先核对当前跟进安排。');

export function checkFields(args: unknown, keys: string[]): asserts args is Fields {
  if (!args || typeof args !== 'object' || ![Object.prototype,null].includes(Object.getPrototypeOf(args)) ||
      Reflect.ownKeys(args).some(key => typeof key!=='string' || !keys.includes(key))) throw invalid();
}

export function voiceField(value: unknown, limit=80) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /\p{Cc}/u.test(value)) throw invalid();
  return value.trim();
}

function deadline(value: unknown, now:number) {
  if (value === undefined) return;
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!(at > now) || goalDateField(at) !== value) throw invalid();
  return at;
}

function integer(value:unknown, min:number, max:number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}

function meetingFields(args: Fields, draft: MeetingDraft, now:number) {
  const next = { ...draft };
  if (args.subject !== undefined) next.subject = voiceField(args.subject);
  if (args.day !== undefined) {
    const day = voiceField(args.day,10);
    const stamp = Date.parse(day+'T12:00');
    if (!Number.isFinite(stamp) || day !== goalDateField(stamp).slice(0,10) || day < goalDateField(now).slice(0,10)) throw invalid();
    next.day = day;
  }
  if (args.duration !== undefined) next.duration = integer(args.duration,1,1440);
  if (args.count !== undefined) next.count = integer(args.count,2,8);
  if (args.parties !== undefined) {
    if (!Array.isArray(args.parties) || !args.parties.length || args.parties.length>8) throw invalid();
    const names = new Set<string>();
    next.parties = args.parties.map(party => {
      checkFields(party,['name','role']);
      const name=voiceField(party.name,50), key=name.normalize('NFKC').toLowerCase();
      if (names.has(key)) throw invalid();
      names.add(key);
      return {name, role:party.role === undefined || party.role === '' ? '' : voiceField(party.role,50)};
    });
    if (args.count === undefined) next.count = Math.max(next.count,next.parties.length);
  }
  if (next.count < next.parties.length) throw invalid();
  if (args.deadline !== undefined) next.deadline = deadline(args.deadline,now);
  if (next.deadline && next.day && goalDateField(next.deadline).slice(0,10) > next.day) throw invalid();
  return next;
}

export function voiceReplyScope(args: unknown, now=Date.now()) {
  checkFields(args,['action','reference','deadline']);
  if (args.action !== 'reply') throw invalid();
  return {reference:args.reference === null ? null : voiceField(args.reference,254), deadline:deadline(args.deadline,now)};
}

// Host creates the anchor and resolves eligible sources from the actual grant.
// The model may narrow a proposal, never provide source IDs or approval state.
export function voiceWatch(owner:string, title:string, args:Fields, pending?:WatchRequest, now=Date.now()):WatchRequest {
  const supplement=args.action==='supplement';
  if (supplement !== !!pending || pending && pending.owner!==owner ||
      !supplement && args.action!=='track' && args.action!=='meeting' ||
      supplement && Object.keys(args).length===1) throw invalid();
  const request:WatchRequest=pending ? {...pending} :
    {owner,title:voiceField(title,2000),created:now,anchor:randomUUID()};
  const voice = {...pending?.voice};
  if (pending?.meeting || args.action==='meeting') {
    checkFields(args,['action','subject','day','duration','deadline','count','parties','useLark']);
    if (args.useLark!==undefined && typeof args.useLark!=='boolean') throw invalid();
    if (args.useLark!==undefined) voice.useLark=args.useLark;
    const before=pending?meetingDraft(pending):{count:2,parties:[]};
    voice.meeting=meetingFields(args,before,now);
    const newNames=voice.meeting.parties.filter(p=>!before.parties.some(prior=>prior.name===p.name));
    // Match literal identity fields, never routing words. A model cannot add
    // an unspoken contact or carry a previous chat delegation to a new peer.
    if(newNames.some(p=>!title.normalize('NFKC').includes(p.name.normalize('NFKC'))))throw invalid();
    if(pending&&newNames.length&&args.useLark===undefined&&voice.useLark)delete voice.useLark;
    // The snapshot contains previous typed supplements. Never replay speech
    // through the keyboard date, participant or delegation parsers.
    return {...request,voice,meeting:true,deadline:voice.meeting.deadline,supplemented:undefined};
  }
  checkFields(args,['action','deadline','operator','threshold','askCondition','source','topic','roster','venueDraft']);
  if (args.deadline!==undefined) request.deadline=deadline(args.deadline,now);
  if (args.operator!==undefined || args.threshold!==undefined) {
    const condition={kind:'attendeeCount',operator:args.operator,threshold:args.threshold};
    if (!validWatchCondition(condition) || args.askCondition!==undefined) throw invalid();
    request.condition=condition;
    delete request.askCondition;
  }
  if (args.askCondition!==undefined) {
    if (args.askCondition!==true) throw invalid();
    request.askCondition=true;
    delete request.condition;
  }
  if (args.source!==undefined) {
    const source=args.source;
    if (source!=='files' && source!=='calendar' && source!=='mail' && source!=='larkChat' &&
        source!=='larkDoc' && source!=='browser') throw invalid();
    voice.source=source;
  }
  if (args.topic!==undefined) voice.topic=voiceField(args.topic);
  if (args.roster!==undefined) {
    if (args.roster!==true || !voice.topic) throw invalid();
    voice.roster=true;
  }
  if (args.venueDraft!==undefined) {
    if (args.venueDraft!==true) throw invalid();
    voice.venueDraft=true;
  }
  return {...request,voice};
}
