import type { DatabaseSync } from 'node:sqlite';
import type { CompanionAlert, CompanionPrefs, ConflictDecision, CompanionRef, DataClass, SourceKind } from './companion-contract';
import type { ConflictOpportunity } from './companion-conflicts';
import { shouldNotify } from './companion-policy';
import type { Message } from './shared';

export type WorkOrigin = {categories:DataClass[]; sources:{kind:SourceKind; binding:string; epoch:number}[]; sensed?:string};

// The chat and the recommendation shelf are projections. Never copy a prepared
// document, an observed screen or a prompt into an alert or a quote index.
export class CompanionEvents {
  constructor(private db:DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_companion_events (
        owner TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,target TEXT,body TEXT NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner,id)
      );
      CREATE TABLE IF NOT EXISTS pi_companion_bindings (
        owner TEXT NOT NULL,kind TEXT NOT NULL,binding TEXT NOT NULL,PRIMARY KEY(owner,kind)
      );
      CREATE TABLE IF NOT EXISTS pi_companion_origins (
        owner TEXT NOT NULL,id TEXT NOT NULL,origin TEXT NOT NULL,PRIMARY KEY(owner,id)
      );
      CREATE TABLE IF NOT EXISTS pi_companion_quotes (
        owner TEXT NOT NULL,request TEXT NOT NULL,ref TEXT NOT NULL,PRIMARY KEY(owner,request)
      );
    `);
  }
  add(owner:string,item:CompanionAlert) {
    return !!this.db.prepare('INSERT OR IGNORE INTO pi_companion_events(owner,id,at,target,body) VALUES (?,?,?,?,?)')
      .run(owner,item.id,item.at,item.target??null,JSON.stringify(item)).changes;
  }
  private permitted(item:CompanionAlert,prefs:CompanionPrefs) {
    if(!item.id.startsWith('conflict:'))return true;
    const grants=item.conflict?.grants;
    return grants ? grants.every(({kind,epoch})=>{
      const g=prefs.grants[kind];
      return g?.enabled && g.watch && g.updatedAt===epoch;
    }) : !!prefs.grants.calendar?.enabled && !!prefs.grants.calendar.watch;
  }
  list(owner:string,prefs?:CompanionPrefs): CompanionAlert[] {
    return this.db.prepare('SELECT body,seen FROM pi_companion_events WHERE owner=? ORDER BY at DESC LIMIT 500')
      .all(owner).map(r=>({...JSON.parse(String(r.body)),read:!!r.seen}))
      .filter(item=>!prefs||this.permitted(item,prefs));
  }
  /** Store only busy times and a tentative alternative. A re-scan upgrades an existing reminder
   * in place, and never reopens an explicitly settled decision. */
  recordConflicts(owner:string, choices:ConflictOpportunity[], prefs:CompanionPrefs, now:number) {
    const deliver:CompanionAlert[]=[];
    for(const choice of choices) {
      const {priority,notice}=choice;
      if(!shouldNotify(prefs,priority,now)||!notice.scenes.every(scene=>shouldNotify(prefs,priority,now,scene)))continue;
      const key='conflict:'+choice.fingerprint;
      const row=this.db.prepare("SELECT body FROM pi_companion_events WHERE owner=? AND id IN (?,?,?) ORDER BY at DESC LIMIT 1")
        .get(owner,key,key+':important',key+':urgent');
      const prior:CompanionAlert|undefined=row && JSON.parse(String(row.body));
      const active=prior?.conflict;
      if(prior){
        if(active?.decision==='manual'||active?.decision==='draft')continue;
        if(active?.remindAt!==undefined ? now<active.remindAt : !(prior.priority==='important'&&priority==='urgent')){
          // Another event may now occupy the suggested slot. Refresh in place
          // without reopening a read alert or notifying the user a second time.
          if(active && !active.decision && this.permitted(prior,prefs) &&
            (active.suggestion?.start!==notice.suggestion?.start || active.suggestion?.end!==notice.suggestion?.end)){
            active.suggestion=notice.suggestion;
            active.version=Math.max(now,active.version+1);
            this.db.prepare('UPDATE pi_companion_events SET body=? WHERE owner=? AND id=? AND body=?')
              .run(JSON.stringify(prior),owner,prior.id,String(row!.body));
          }
          continue;
        }
      }
      const item:CompanionAlert={category:'reminder',id:prior?.id??key,at:now,
        priority,title:notice.title,text:notice.text};
      if(notice.slots && choice.validUntil){
        const grants=[...new Set(choice.materials.map(m=>m.kind))].map(kind=>({kind,epoch:prefs.grants[kind]?.updatedAt}));
        const slots=notice.slots.map(({start,end},i)=>{
          const sample=choice.materials[i];
          const source=sample.kind==='calendar' ? sample.scene :
            sample.kind==='lark'||sample.kind==='mail' ? sample.kind : undefined;
          return {start,end,...(source && {source})};
        });
        item.conflict={slots,version:Math.max(now,(active?.version??0)+1),until:choice.validUntil,grants,
          ...(notice.suggestion && {suggestion:notice.suggestion})};
      }
      if(!this.permitted(item,prefs))continue;
      if(prior){
        const changed=this.db.prepare('UPDATE pi_companion_events SET at=?,body=?,seen=0 WHERE owner=? AND id=? AND body=?')
          .run(now,JSON.stringify(item),owner,item.id,String(row!.body));
        if(changed.changes)deliver.push(item);
      }else if(this.add(owner,item))deliver.push(item);
    }
    return deliver;
  }
  nextReminder(owner:string,now:number):number|undefined {
    const t=this.db.prepare(`SELECT MIN(json_extract(body,'$.conflict.remindAt')) AS next FROM pi_companion_events
      WHERE owner=? AND id LIKE 'conflict:%' AND json_extract(body,'$.conflict.remindAt')>?`).get(owner,now)?.next;
    return typeof t==='number'?t:undefined;
  }
  decide(owner:string,id:string,version:number,decision:ConflictDecision,prefs:CompanionPrefs,now:number) {
    const stale=()=>Error('提醒已处理、已过期或资料授权已变化。请刷新后核对。');
    if(typeof id!=='string'||!id.startsWith('conflict:')||!['manual','draft','snooze'].includes(decision))throw stale();
    const row=this.db.prepare('SELECT body FROM pi_companion_events WHERE owner=? AND id=?').get(owner,id);
    if(!row)throw stale();
    const item:CompanionAlert=JSON.parse(String(row.body));
    const conflict=item.conflict;
    if(!conflict||conflict.decision||version!==conflict.version||now>=conflict.until||!this.permitted(item,prefs))throw stale();
    if(decision==='snooze'){
      const at=now+10*60_000;
      if(!prefs.proactive||at>=conflict.until)throw Error('无法在冲突结束前再次提醒，请直接处理。');
      conflict.remindAt=at;
    }
    conflict.decision=decision;
    conflict.version++;
    const result=this.db.prepare('UPDATE pi_companion_events SET seen=1,body=? WHERE owner=? AND id=? AND body=?')
      .run(JSON.stringify(item),owner,id,String(row.body));
    if(!result.changes)throw stale();
    return conflict.remindAt;
  }
  mark(owner:string,id:string){
    this.db.prepare('UPDATE pi_companion_events SET seen=1 WHERE owner=? AND id=?').run(owner,id);
  }
  setBinding(owner:string,kind:SourceKind,value:string,prefs?:CompanionPrefs){
    // Remove stale slots on a scope change. Never redisplay a prior grant's data after reconnect.
    if(prefs && (kind==='calendar'||kind==='mail'||kind==='lark')){
      const remove=this.db.prepare('DELETE FROM pi_companion_events WHERE owner=? AND id=?');
      const rows=this.db.prepare("SELECT body FROM pi_companion_events WHERE owner=? AND id LIKE 'conflict:%'").all(owner);
      for(const row of rows){
        const item:CompanionAlert=JSON.parse(String(row.body));
        if(!this.permitted(item,prefs))remove.run(owner,item.id);
      }
    }
    if (!value) this.db.prepare('DELETE FROM pi_companion_bindings WHERE owner=? AND kind=?').run(owner,kind);
    else this.db.prepare('INSERT OR REPLACE INTO pi_companion_bindings VALUES (?,?,?)').run(owner,kind,value);
  }
  binding(owner:string,kind:SourceKind) {
    const row=this.db.prepare('SELECT binding FROM pi_companion_bindings WHERE owner=? AND kind=?').get(owner,kind);
    return row ? String(row.binding) : '';
  }
  saveOrigin(owner:string,id:string,origin:WorkOrigin) {
    this.db.prepare('INSERT OR REPLACE INTO pi_companion_origins VALUES (?,?,?)').run(owner,id,JSON.stringify(origin));
  }
  origin(owner:string,id:string):WorkOrigin|undefined {
    const r=this.db.prepare('SELECT origin FROM pi_companion_origins WHERE owner=? AND id=?').get(owner,id);
    return r ? JSON.parse(String(r.origin)) : undefined;
  }
  quote(owner:string,request:string,ref:CompanionRef){
    this.db.prepare('INSERT OR IGNORE INTO pi_companion_quotes VALUES (?,?,?)').run(owner,request,
      JSON.stringify({kind:ref.kind,id:ref.id,version:ref.version}));
  }
  project(owner:string,messages:Message[]):Message[]{
    const rows=this.db.prepare(`SELECT h.entry_id,q.ref FROM pi_companion_quotes q JOIN pi_input_handoffs h
      ON h.sid=q.owner AND h.request_id=q.request WHERE q.owner=? AND h.phase='received'`).all(owner);
    if (!rows.length) return messages;
    const refs=new Map(rows.map(r=>[String(r.entry_id),JSON.parse(String(r.ref)) as CompanionRef]));
    return messages.map(m=>{
      const ref=m.role==='user' && refs.get(m.entryId??m.id);
      return ref ? {...m,companionRef:ref} : m;
    });
  }
  // Drop dangling links on expiry, scoped deletion, and migration.
  prune(owner:string,ids:Set<string>) {
    const dropEvent=this.db.prepare('DELETE FROM pi_companion_events WHERE owner=? AND target=?');
    const dropOrigin=this.db.prepare('DELETE FROM pi_companion_origins WHERE owner=? AND id=?');
    const dropQuote=this.db.prepare("DELETE FROM pi_companion_quotes WHERE owner=? AND json_extract(ref,'$.id')=?");
    const rows=this.db.prepare(`SELECT id FROM pi_companion_origins WHERE owner=?
      UNION SELECT target AS id FROM pi_companion_events WHERE owner=? AND target IS NOT NULL
      UNION SELECT json_extract(ref,'$.id') AS id FROM pi_companion_quotes WHERE owner=?`).all(owner,owner,owner);
    for(const row of rows) if(typeof row.id==='string'&&!ids.has(row.id)){
      dropEvent.run(owner,row.id);dropOrigin.run(owner,row.id);dropQuote.run(owner,row.id);
    }
    this.db.prepare(`DELETE FROM pi_companion_quotes WHERE owner=? AND request NOT IN
      (SELECT id FROM commands WHERE sid=?)`).run(owner,owner);
  }
  clear(owner:string){
    for(const table of ['events','bindings','origins','quotes'])
      this.db.prepare('DELETE FROM pi_companion_'+table+' WHERE owner=?').run(owner);
  }
}
