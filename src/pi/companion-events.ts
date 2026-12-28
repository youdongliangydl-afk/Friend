import type { DatabaseSync } from 'node:sqlite';
import type { CompanionAlert, CompanionRef, DataClass, SourceKind } from './companion-contract';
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
  list(owner:string): CompanionAlert[] {
    return this.db.prepare('SELECT body,seen FROM pi_companion_events WHERE owner=? ORDER BY at DESC LIMIT 500')
      .all(owner).map(r=>({...JSON.parse(String(r.body)),read:!!r.seen}));
  }
  mark(owner:string,id:string){
    this.db.prepare('UPDATE pi_companion_events SET seen=1 WHERE owner=? AND id=?').run(owner,id);
  }
  setBinding(owner:string,kind:SourceKind,value:string){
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
