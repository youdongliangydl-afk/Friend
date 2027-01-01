import { isReplyWatchAnchor } from './companion-reply-intent';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sources, type CompanionPrefs, type MatterWatch, type Meeting, type MeetingParty, type PortableMatter, type Preparation,
  type ProfileOption, type SourceKind, type WatchCommand, type WatchTarget } from './companion-contract';
import { sourceObjects, watchedObjects } from './companion-source-access';
import { permits, shouldNotify } from './companion-policy';
import { needsWatchCondition, replyReminderLead, validWatchCondition, watchCondition, watchConditionSource, type WatchCondition } from './companion-watch-rules';
import { watchRosterDraft, selectRosterDraft } from './companion-roster-draft';
import { digest, omitted } from './companion-opportunities';
import { meetingEvidence, thresholdResult, watchCount, watchResult, watchSnapshot, type MeetingRead, type WatchFact } from './companion-watch-results';
import { alignMeeting, createMeeting, manualMeetingReply } from './companion-meeting';
import type { OutgoingInquiry } from './companion-outgoing-contract';
import type { PrivateWorkResult } from './companion-work';

const stale=()=>Error('这件事已更新或结束，请重新核对。');
const sourceError='资料范围或授权已变化，请重新确认跟进范围。';
const disabled='主动工作已关闭，请在设置里核对用量后开启。';
const noModel='请在设置中确认主动工作模型及对话与应用资料授权。';
const exhausted='本月主动工作额度已用完。';
const offline='本机离线，联网后请核对再恢复。';
const editable=(item:MatterWatch)=>item.state==='active'||item.state==='paused';
type Authority={kind:SourceKind;object:string;epoch:number;binding:string};
type StoredWatch={
  item:MatterWatch; route:string; approved:Authority[]; since:number; seen:string[];
  signature?:string; previousTargets?:string[]; direct?:string[]; inquirySubmitted?:true;
  conditionPublished?:true; replyNudges?:Record<string,'shown'|'suppressed'>;
};
type Access={
  prefs:(owner:string)=>CompanionPrefs;
  profile:(owner:string,prefs:CompanionPrefs)=>ProfileOption|undefined;
  route:(profile:ProfileOption)=>string;
  binding:(owner:string,kind:SourceKind)=>string;
  valid:(owner:string,kind:SourceKind,scope:string,binding:string)=>boolean;
  available:(owner:string,prefs:CompanionPrefs)=>number;
  online:()=>boolean;
  locked:()=>boolean;
};

export function checkWatchTargets(targets:WatchTarget[],prefs:CompanionPrefs,automatic=true) {
  if (!Array.isArray(targets)||!targets.length||targets.length>8) throw Error('请选择 1 到 8 个资料对象。');
  const used=new Set<string>();
  return Array.from(targets,t=>{
    if (!t || !sources.includes(t.kind) || t.kind==='work' || typeof t.object!=='string' ||
        (t.filter!==undefined && (typeof t.filter!=='string' || t.filter.length>80 || /\p{Cc}/u.test(t.filter)))) throw Error(sourceError);
    const grant=prefs.grants[t.kind];
    const objects=automatic?watchedObjects(t.kind,grant):sourceObjects(t.kind,grant.scope);
    const key=digest(t.kind,t.object);
    if (!grant.enabled || !objects.includes(t.object) || used.has(key)) throw Error(sourceError);
    used.add(key);
    return {kind:t.kind,object:t.object,...(t.filter?.trim() && {filter:t.filter.trim()})};
  });
}

function deadline(value: number, now:number) {
  if (!Number.isSafeInteger(value)||value<=now||!Number.isFinite(new Date(value).getTime())) throw Error('请确认未来的截止时间。');
  return value;
}

function cleanCondition(condition: WatchCondition | undefined) {
  if (!condition) return;
  const {kind,operator,threshold}=condition;
  return {kind,operator,threshold};
}

function archive(item:MatterWatch,drafts:Preparation[]) {
  if (drafts.length) item.archived=[...drafts,...item.archived??[]];
}

function retire(item:MatterWatch) {
  if (item.result) archive(item,item.result.drafts.filter(d=>d.state==='adopted'));
  delete item.result;
  delete item.roster;
  delete item.progress;
}

function sameObject(a:WatchTarget,b:WatchTarget) {
  return a.kind===b.kind && a.object===b.object;
}

function meetingTargets(meeting:Meeting,targets:WatchTarget[]) {
  const requested=meeting.parties.flatMap(p=>p.target?[p.target]:[]);
  if (!Array.isArray(targets)||targets.length!==requested.length||requested.some((t,i)=>
    !targets[i] || !sameObject(t,targets[i]) || t.filter!==targets[i].filter)) throw Error(sourceError);
  // A mailbox/conversation is read once. Filtering is per author, below.
  return requested.filter((t,i)=>requested.findIndex(other=>sameObject(t,other))===i);
}

function align(stored:StoredWatch) {
  const meeting=alignMeeting(stored.item.meeting!);
  if (stored.inquirySubmitted) delete meeting.body;
  else if (meeting.askId && stored.direct?.includes(meeting.askId)) meeting.deliverable=true;
  stored.item.meeting=meeting;
}

function revokeParty(stored:StoredWatch,party:MeetingParty) {
  const {item}=stored;
  const target=party.target;
  delete party.reply;delete party.sender;delete party.target;delete party.unavailable;
  party.revoked=true;
  stored.direct=stored.direct?.filter(id=>id!==party.id);
  if (target && !item.meeting!.parties.some(p=>p.target && sameObject(p.target,target))) {
    const retired=stored.approved.filter(a=>sameObject(a,target));
    stored.previousTargets=[...stored.previousTargets??[],...retired.map(a=>digest(a))];
    stored.approved=stored.approved.filter(a=>!sameObject(a,target));
    item.targets=item.targets.filter(t=>!sameObject(t,target));
  }
  align(stored);
}

/** A time-limited follow-up is not a long-term goal. It uses the same owner
 * and scheduler, but never inherits a goal's explicit-assignment budget exemption. */
export class CompanionWatches {
  constructor(private db:DatabaseSync,private access:Access,private now=Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_watches(
      owner TEXT NOT NULL, id TEXT NOT NULL, anchor TEXT NOT NULL, version INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(owner,id), UNIQUE(owner,anchor)
    ) STRICT`);
  }
  private rows(owner:string) {
    return this.db.prepare('SELECT data FROM pi_companion_watches WHERE owner=? ORDER BY rowid DESC')
      .all(owner).map(row=>JSON.parse(String(row.data)) as StoredWatch);
  }
  version(owner:string,id:string) {
    return this.db.prepare('SELECT version FROM pi_companion_watches WHERE owner=? AND id=?').get(owner,id)?.version;
  }
  private get(owner:string,id:string) {
    const row=this.db.prepare('SELECT data FROM pi_companion_watches WHERE owner=? AND id=?').get(owner,id);
    return row?JSON.parse(String(row.data)) as StoredWatch:undefined;
  }
  private save(owner:string,stored:StoredWatch,changed=true) {
    const item=stored.item;
    const version=item.version;
    if (changed) {item.version++;item.updated=this.now();}
    if (!this.db.prepare('UPDATE pi_companion_watches SET version=?,data=? WHERE owner=? AND id=? AND version=?')
      .run(item.version,JSON.stringify(stored),owner,item.id,version).changes) throw stale();
  }
  private authority(owner:string,targets:WatchTarget[],prefs:CompanionPrefs) {
    return checkWatchTargets(targets,prefs).map(({kind,object})=>{
      const binding=this.access.binding(owner,kind);
      const grant=prefs.grants[kind];
      if (!binding || !this.access.valid(owner,kind,grant.scope,binding)) throw Error(sourceError);
      return {kind,object,epoch:grant.updatedAt,binding};
    });
  }
  private allowed(owner:string,stored:StoredWatch,prefs:CompanionPrefs) {
    return stored.approved.every(({kind,object,epoch,binding})=>{
      const grant=prefs.grants[kind];
      return grant.updatedAt===epoch && watchedObjects(kind,grant).includes(object) &&
        this.access.binding(owner,kind)===binding && this.access.valid(owner,kind,grant.scope,binding);
    });
  }
  private route(owner:string,prefs:CompanionPrefs) {
    const model=this.access.profile(owner,prefs);
    return model&&permits(prefs,model.identity,['chat','apps']) ? this.access.route(model) : undefined;
  }
  private issue(owner:string,stored:StoredWatch,prefs:CompanionPrefs,budget:boolean) {
    if (stored.item.meeting && !stored.approved.length) return; // Paste-only, no background work.
    if (!prefs.proactive) return disabled;
    if (!this.access.online()) return offline;
    if (this.access.locked()) return '本机已锁定，请解锁后恢复。';
    if (budget && this.access.available(owner,prefs)<=0) return exhausted;
    if (!stored.route || this.route(owner,prefs)!==stored.route) return noModel;
    if (!this.allowed(owner,stored,prefs)) return sourceError;
  }
  private reconcileParties(owner:string,stored:StoredWatch,prefs:CompanionPrefs) {
    const meeting=stored.item.meeting;
    if (!meeting || this.allowed(owner,stored,prefs)) return false;
    // Narrowing the list of watched chats changes the grant epoch for all of
    // them. Retain only still-selected objects on the same bound account.
    const removed=stored.approved.filter(a=>!watchedObjects(a.kind,prefs.grants[a.kind]).includes(a.object));
    for (const auth of stored.approved) {
      const {kind,binding}=auth,grant=prefs.grants[kind];
      if (!removed.includes(auth) && this.access.binding(owner,kind)===binding &&
          this.access.valid(owner,kind,grant.scope,binding) &&
          (grant.updatedAt===auth.epoch || removed.some(a=>a.kind===kind))) {
        auth.epoch=grant.updatedAt;
        continue;
      }
      for (const party of meeting.parties) {
        if (party.target && sameObject(party.target,auth)) revokeParty(stored,party);
      }
    }
    return true;
  }
  reconcile(owner:string,checkBudget=true) {
    let changed=false;
    for (const stored of this.rows(owner)) {
      const {item}=stored;
      const prefs=this.access.prefs(owner);
      const revised=this.reconcileParties(owner,stored,prefs);
      if (!editable(item)) {
        if (revised) {this.save(owner,stored);changed=true;}
        continue;
      }
      if (item.deadline<=this.now()) {
        item.state='expired';item.reason='已到跟进期限。';retire(item);
      } else if (item.state==='active') {
        const reason=this.allowed(owner,stored,prefs)?this.issue(owner,stored,prefs,checkBudget):sourceError;
        if (!reason && !revised) continue;
        if (reason) {
          item.state='paused';item.reason=reason;
          if (reason===sourceError) retire(item);
          else if (item.result) delete item.result.replyReminderAt;
        }
      } else if (!this.allowed(owner,stored,prefs) && (item.result || item.roster || item.progress)) {
        item.reason=sourceError;retire(item);
      } else if (!revised) continue;
      this.save(owner,stored); changed=true;
    }
    return changed;
  }
  list(owner:string) {
    return this.rows(owner).map(({item})=>{
      if (item.result) item.result.drafts=item.result.drafts.filter(d=>d.state==='adopted'||d.expires>this.now());
      return item;
    });
  }
  active(owner:string) {
    return this.rows(owner).filter(({item})=>item.state==='active'&&item.deadline>this.now()&&item.targets.length)
      .sort((a,b)=>(a.item.lastChecked??0)-(b.item.lastChecked??0));
  }
  // Pausing or stopping must not immediately fall back to an unrestricted
  // gallery scan of the same object. Explicit changes of grant reset this.
  reserved(owner:string) {
    return new Set(this.rows(owner).flatMap(s=>[...s.approved.map(a=>digest(a)),...s.previousTargets??[]]));
  }
  ordinary(owner:string,prefs:CompanionPrefs,kind:SourceKind,reserved:Set<string>) {
    const grant=prefs.grants[kind];
    return watchedObjects(kind,grant).filter(object=>
      !reserved.has(digest({kind,object,epoch:grant.updatedAt,binding:this.access.binding(owner,kind)})));
  }
  act(owner:string,c:WatchCommand,voice?:MatterWatch['voice']) {
    const now=this.now();
    const prefs=this.access.prefs(owner);
    if (c.op==='watchCreate') {
      if (typeof c.anchor!=='string'||!/^[\w-]{1,180}$/u.test(c.anchor)||typeof c.title!=='string'||
        !c.title.trim()||c.title.length>2000||c.title.includes('\0')) throw Error('请确认要跟进的内容。');
      const meeting=c.meeting===undefined?undefined:createMeeting(c.meeting,now,c.deadline,randomUUID);
      if (c.condition!==undefined && (meeting || !validWatchCondition(c.condition))) throw Error('请确认提醒人数。');
      const existing=this.db.prepare('SELECT data FROM pi_companion_watches WHERE owner=? AND anchor=?').get(owner,c.anchor);
      const previous=existing?JSON.parse(String(existing.data)) as StoredWatch:undefined;
      const prior=previous?.item;
      const structured=!!(prior?prior.voice:voice) || isReplyWatchAnchor(c.anchor);
      const condition=meeting?undefined:cleanCondition(c.condition)??(structured?undefined:watchCondition(c.title));
      if (!structured && !meeting && !condition && needsWatchCondition(c.title)) throw Error('请确认提醒人数。');
      const targets=meeting?meetingTargets(meeting,c.targets):checkWatchTargets(c.targets,prefs);
      if (condition && targets.some(target=>!watchConditionSource(target.kind))) throw Error('请选择报名资料。');
      if (prior && previous) {
        if (prior.title!==c.title.trim() || prior.deadline!==c.deadline || digest(prior.targets)!==digest(targets) ||
            !!prior.meeting!==!!meeting || digest(prior.condition??null)!==digest(condition??null) ||
            (meeting && previous.signature!==digest(c.meeting))) throw stale();
        return prior;
      }
      const item:MatterWatch={...(voice&&{voice}),id:randomUUID(),anchor:c.anchor,title:c.title.trim(),deadline:deadline(c.deadline,now),
        targets,state:'active',created:now,updated:now,version:1,...(meeting&&{meeting}),...(condition&&{condition})};
      const stored:StoredWatch={item,route:targets.length?this.route(owner,prefs)??'':'',
        approved:targets.length?this.authority(owner,targets,prefs):[],since:now,seen:[],
        ...(meeting&&{signature:digest(c.meeting),direct:[]})};
      const issue=this.issue(owner,stored,prefs,true);
      if (issue) throw Error(issue);
      this.db.prepare('INSERT INTO pi_companion_watches VALUES (?,?,?,?,?)')
        .run(owner,item.id,item.anchor,item.version,JSON.stringify(stored));
      return item;
    }
    const stored=typeof c.id==='string'&&this.get(owner,c.id);
    if (!stored || !editable(stored.item) || stored.item.version!==c.version || stored.item.deadline<=now) throw stale();
    const {item}=stored;
    if (c.condition!==undefined && c.action!=='change') throw stale();
    switch (c.action) {
      case 'roster':
        if (item.state!=='active' || !item.roster || !c.decision || !this.allowed(owner,stored,prefs)) throw stale();
        item.roster=selectRosterDraft(item.roster,c.decision);
        break;
      case 'snoozeReply': {
        const due=item.result?.replyDeadline?.at;
        if (!due || due<=now || item.result?.dismissed || !item.result?.replyReminderAt ||
          !this.allowed(owner,stored,prefs)) throw stale();
        (stored.replyNudges??={})[due]='suppressed';
        delete item.result.replyReminderAt;
        break;
      }
      case 'reply':
      case 'revoke': {
        const party=item.meeting?.parties.find(p=>p.id===c.partyId);
        if (!item.meeting || !party || c.targets!==undefined || c.deadline!==undefined) throw stale();
        if (c.action==='revoke') {
          if (party.revoked || c.quote!==undefined) throw stale();
          revokeParty(stored,party);
        } else {
          if (item.state!=='active'||typeof c.quote!=='string'||!this.allowed(owner,stored,prefs)) throw stale();
          const reply=manualMeetingReply(c.quote,item.meeting.day,now,randomUUID());
          if (party.reply?.source==='manual' && party.reply.quote===reply.quote) return item;
          stored.direct=stored.direct?.filter(id=>id!==party.id);
          party.reply=reply;delete party.unavailable;
          align(stored);
        }
        break;
      }
      case 'pause':
        if (item.state!=='active') throw stale();
        item.state='paused';item.reason='你已暂停这件事。';
        if (item.result) delete item.result.replyReminderAt;
        break;
      case 'stop':
      case 'handled':
        item.state=c.action==='stop'?'stopped':'handled';
        item.reason=c.action==='stop'?'已结束跟进。':'你已处理。';retire(item);break;
      case 'dismiss':
        if (!item.result || item.result.dismissed) throw stale();
        item.result.dismissed=true;break;
      case 'resume':
      case 'change': {
        if (c.action==='resume') {
          if (item.state!=='paused'||c.targets!==undefined||c.deadline!==undefined ||
            !item.targets.length && !!stored.previousTargets?.length) throw stale();
        } else {
          if (item.meeting || !c.targets || c.deadline===undefined ||
            c.condition!==undefined && !validWatchCondition(c.condition)) throw stale();
          const condition=cleanCondition(c.condition)??item.condition;
          const targets=checkWatchTargets(c.targets,prefs);
          if (condition && targets.some(target=>!watchConditionSource(target.kind))) throw Error('请选择报名资料。');
          const approved=this.authority(owner,targets,prefs);
          const route=this.route(owner,prefs)??'';
          if (digest(targets,approved,route,condition??null)!==digest(item.targets,stored.approved,stored.route,item.condition??null)) {
            stored.previousTargets=[...new Set([...stored.previousTargets??[],...stored.approved.map(a=>digest(a))])];
            retire(item);stored.seen=[];stored.since=now;delete stored.signature;delete item.lastChecked;
            delete stored.conditionPublished;
          }
          item.targets=targets;item.condition=condition;stored.approved=approved;stored.route=route;item.deadline=deadline(c.deadline,now);
          for (const d of item.result?.drafts??[]) d.expires=Math.min(d.expires,item.deadline);
        }
        const issue=this.issue(owner,stored,prefs,true);
        if (issue) throw Error(issue);
        if (c.action==='resume') {item.state='active';delete item.reason;}
        break;
      }
      default: throw stale();
    }
    this.save(owner,stored);
    return item;
  }
  pauseStatus(owner:string,id:string): {item:MatterWatch; resumeIssue?:'authorization'|'expired'|'offline'|'blocked'} | undefined {
    const stored=this.get(owner,id);
    if (!stored) return;
    const {item}=stored;
    if (item.deadline<=this.now() || item.state==='expired') return {item,resumeIssue:'expired'};
    const prefs=this.access.prefs(owner);
    if (!this.allowed(owner,stored,prefs) || !item.targets.length && !!stored.previousTargets?.length)
      return {item,resumeIssue:'authorization'};
    const issue=this.issue(owner,stored,prefs,true);
    if (issue) return {item,resumeIssue:issue===offline?'offline':'blocked'};
    if (!editable(item)) return {item,resumeIssue:'blocked'};
    return {item};
  }
  /** The existing scheduler owns this clock. Read no additional source and
   * keep the once-per-deadline decision across restarts and equivalent replies. */
  markReplyReminders(owner:string,prefs:CompanionPrefs,only?:ReadonlySet<string>) {
    const now=this.now();
    let changed=false;
    for (const stored of this.active(owner)) {
      const {item}=stored;
      if (only && !only.has(item.id)) continue;
      const result=item.result;
      const due=result?.replyDeadline?.at;
      if (!result || result.dismissed || due===undefined || due<=now || due-now>replyReminderLead ||
          stored.replyNudges?.[due] || this.issue(owner,stored,prefs,true) ||
          !shouldNotify(prefs,'important',now,result.replyDeadline?.scene)) continue;
      (stored.replyNudges??={})[due]='shown';
      result.replyReminderAt=now;
      this.save(owner,stored);
      changed=true;
    }
    return changed;
  }
  current(owner:string,item:MatterWatch) {
    const row=this.get(owner,item.id);
    return !!row && row.item.state==='active' && row.item.version===item.version && row.item.deadline>this.now() &&
      !this.issue(owner,row,this.access.prefs(owner),false);
  }
  // Erasing a submitted letter must not turn the same matter back into a new request.
  rememberInquiry(owner:string,anchor:string) {
    const stored=anchor.startsWith('meeting:')?this.get(owner,anchor.slice(8)):undefined;
    if (!stored?.item.meeting || stored.inquirySubmitted) return;
    stored.inquirySubmitted=true;
    align(stored);
    this.save(owner,stored);
  }
  inquiry(owner:string,anchor:string):OutgoingInquiry|undefined {
    const stored=anchor.startsWith('meeting:')?this.get(owner,anchor.slice(8)):undefined;
    if (!stored?.item.meeting) return;
    const {item}=stored,meeting=item.meeting!;
    const ask=meeting.parties.find(p=>p.id===meeting.askId);
    const others=meeting.parties.filter(p=>p!==ask);
    const canAsk=!stored.inquirySubmitted && !!ask && meeting.status==='conflict' && item.state==='active' && item.deadline>this.now() &&
      !this.issue(owner,stored,this.access.prefs(owner),true);
    const result:OutgoingInquiry={at:item.created,revision:String(item.version),expires:item.deadline,canAsk,
      subject:meeting.day+' 时间确认',addressee:ask?.name,
      privateTerms:others.flatMap(p=>[p.name,p.sender??'',p.target?.kind==='lark'?p.target.object:''].filter(Boolean)),
      privateQuotes:others.flatMap(p=>p.reply?[p.reply.quote]:[])};
    if (!canAsk || !ask?.target || !ask.sender || !meeting.deliverable || ask.reply?.source!==ask.target.kind) return result;
    const auth=stored.approved.find(a=>sameObject(a,ask.target!));
    if (auth && (auth.kind==='lark'||auth.kind==='mail')) {
      result.target={kind:auth.kind,to:auth.kind==='mail'?ask.sender:auth.object,binding:auth.binding,revision:auth.epoch,direct:true};
    }
    return result;
  }
  recordMeeting(owner:string,watch:MatterWatch,reads:MeetingRead[]) {
    const stored=this.get(owner,watch.id);
    if (!stored?.item.meeting || !this.current(owner,watch)) throw stale();
    const {item}=stored,meeting=item.meeting!,now=this.now(),prefs=this.access.prefs(owner);
    // Redelivery of the same original words may carry a newer provider id or
    // timestamp. Keep the newest evidence for ordering without reopening the
    // card or invalidating a confirmation that still has the same basis.
    const signature=(m:Meeting)=>digest({...m,parties:m.parties.map(p=>({
      ...p,reply:p.reply && {...p.reply,at:undefined,key:undefined},
    }))});
    const before=signature(meeting);
    const direct=new Set(stored.direct);
    let verified=true;
    for (const party of meeting.parties) {
      if (!party.target) continue;
      const rows=reads.find(r=>sameObject(r.target,party.target!))?.samples;
      if (!rows) {
        verified=false;
        party.unavailable=true;direct.delete(party.id);
        if (party.reply?.source!=='manual') delete party.reply;
        continue;
      }
      delete party.unavailable;
      const found=meetingEvidence(meeting,party,rows,stored.since,now,prefs);
      if (!found || party.reply && (found.reply.at<party.reply.at ||
          found.reply.at===party.reply.at && party.reply.source==='manual')) {
        if (party.reply?.source!=='manual') verified=false;
        continue;
      }
      party.reply=found.reply;
      if (found.direct) direct.add(party.id);
      else direct.delete(party.id);
    }
    stored.direct=[...direct];align(stored);
    if (reads.every(r=>r.samples)) item.lastChecked=now;
    const changed=before!==signature(item.meeting!);
    this.save(owner,stored,changed);
    return {changed,verified};
  }
  fail(owner:string,item:MatterWatch,reason:string) {
    const stored=this.get(owner,item.id);
    if (!stored || stored.item.version!==item.version || stored.item.state!=='active') return;
    stored.item.state='paused';stored.item.reason=this.issue(owner,stored,this.access.prefs(owner),true)??reason;
    if (stored.item.result) delete stored.item.result.replyReminderAt;
    this.save(owner,stored);
  }
  record(owner:string,watch:MatterWatch,facts:WatchFact[],keys:string[],result?:PrivateWorkResult,sessionId?:string,
    fullFacts=facts) {
    const stored=this.get(owner,watch.id);
    if (!stored || stored.item.meeting || !this.current(owner,watch)) throw stale();
    const {item}=stored;
    const now=this.now(), prefs=this.access.prefs(owner);
    const previousRoster=item.roster;
    const roster=watchRosterDraft(item,fullFacts,now);
    if (roster && roster.fingerprint!==previousRoster?.fingerprint) item.roster=roster;
    else if (!roster) delete item.roster;
    let changed=previousRoster!==item.roster;
    if (item.condition) {
      const reading=watchCount(fullFacts);
      const count=reading?.count;
      if (item.progress?.count!==count) {
        if (item.result) {
          archive(item,item.result.drafts);
          delete item.result;
        }
        changed=true;
      }
      if (reading) {
        item.progress={count:reading.count,at:reading.sample.at};
        const passes=item.condition.operator==='above'?reading.count>item.condition.threshold:reading.count>=item.condition.threshold;
        if (passes && !stored.conditionPublished) {
          const next=thresholdResult(item,reading,now);
          if (!omitted(prefs,next.summary)) {
            item.result=next;
            stored.conditionPublished=true;
            changed=true;
          }
        }
      } else delete item.progress;
    } else if (result?.skipped && item.result?.kind==='change' &&
        item.result.evidence.some(e=>!fullFacts.some(f=>f.sample.title===e.title && f.sample.text.includes(e.quote)))) {
      // A prior recommendation with vanished evidence cannot remain actionable.
      archive(item,item.result.drafts.filter(d=>d.state==='adopted'));
      delete item.result;delete stored.signature;changed=true;
    } else if (result && sessionId && !result.skipped && !omitted(prefs,result.body)) {
      const next=watchResult(item,result.body,facts,stored.seen,watchSnapshot(facts),now,sessionId);
      if (next.signature!==stored.signature) {
        if (item.result) archive(item,item.result.drafts);
        item.result=next.result;stored.signature=next.signature;changed=true;
      }
    }
    stored.seen=keys;item.lastChecked=now;
    // A clock-only refresh should not invalidate an otherwise current action.
    this.save(owner,stored,changed);
  }
  draft(owner:string,id:string) {
    for (const stored of this.rows(owner)) {
      const draft=stored.item.result?.drafts.find(d=>d.id===id);
      if (draft) return {stored,draft};
    }
  }
  checkDraft(owner:string,id:string,version:number,revision=false) {
    const found=this.draft(owner,id);
    if (!found || found.draft.version!==version || found.draft.expires<=this.now() ||
        found.stored.item.deadline<=this.now() || !editable(found.stored.item)) throw stale();
    const prefs=this.access.prefs(owner);
    if (!this.allowed(owner,found.stored,prefs)) throw Error(sourceError);
    if (revision && (this.access.locked() || found.stored.route!==this.route(owner,prefs))) throw Error(noModel);
    return found;
  }
  edit(owner:string,id:string,version:number,action:'adopt'|'ignore'|PrivateWorkResult) {
    const {stored,draft}=this.checkDraft(owner,id,version,typeof action!=='string');
    const {item}=stored;
    if (action==='ignore') {
      if (draft.state!=='ready') throw stale();
      item.result!.drafts=item.result!.drafts.filter(d=>d.id!==id);
      if (!item.result!.drafts.length) item.result!.dismissed=true;
    } else if (action==='adopt') {
      if (draft.state!=='ready') throw stale();
      draft.state='adopted';draft.adoptedAt=this.now();draft.version++;
    } else {
      if (action.skipped||!action.title.trim()||!action.body.trim()) throw Error('这次没有取得可用的修改稿。');
      archive(item,[{...draft}]);
      Object.assign(draft,{title:action.title,body:action.body,reason:action.reason,published:this.now(),version:version+1});
    }
    this.save(owner,stored);
  }
  remove(owner:string,id:string) {
    return !!this.db.prepare('DELETE FROM pi_companion_watches WHERE owner=? AND id=?').run(owner,id).changes;
  }
  clear(owner:string) {
    this.db.prepare('DELETE FROM pi_companion_watches WHERE owner=?').run(owner);
  }
  portable(owner:string):PortableMatter[] {
    return this.list(owner).map(item=>({
      id:item.id,title:item.title,goal:item.reason??item.result?.summary??item.title,created:item.created,updated:item.updated,
      status:item.state==='handled'?'done':'todo',tasks:[],
      reports:[...item.result?.drafts??[],...item.archived??[]].map(d=>({
        title:d.title,summary:d.reason,body:d.body,at:d.published,version:d.version,
      })),
    }));
  }
}
