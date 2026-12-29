import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionPolicy, shouldNotify } from '../src/pi/companion-policy';
import { conflictOpportunities } from '../src/pi/companion-conflicts';
import type { CompanionPrefs, SourceSample } from '../src/pi/companion-contract';

const minute=60_000;
const owner='assistant';
const start=Date.parse('2026-12-28T10:00:00Z');
const pair:SourceSample[]=[
  {kind:'calendar',key:'a',title:'家庭私事',text:'私人时间',scene:'life',at:start+25*minute,validUntil:start+90*minute},
  {kind:'calendar',key:'b',title:'内部演示',text:'内部进度',scene:'work',at:start+60*minute,validUntil:start+100*minute},
];
function fixture(t:TestContext) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const policy=new CompanionPolicy(db,()=>start);
  policy.update(owner,{proactive:true});
  policy.source(owner,'calendar',true,'隔离样例',true);
  const prefs=policy.get(owner);
  const events=new CompanionEvents(db);
  const scan=(now:number,patch:Partial<CompanionPrefs>={})=>{
    const settings={...prefs,...patch};
    return events.recordConflicts(owner,conflictOpportunities(pair,settings,now),settings,now);
  };
  return {events,policy,prefs,scan,db};
}

test('ordinary activity stays quiet; cross-scene overlap obeys both notification settings and quiet hours',t=>{
  const {scan,prefs,events}=fixture(t);
  assert.equal(shouldNotify(prefs,'normal',start),false);
  assert.deepEqual(scan(start,{important:false}),[]);
  assert.deepEqual(scan(start,{sceneReminders:{life:'urgent'}}),[]);
  const urgent=start+20*minute;
  const clock=new Date(urgent);
  const at=clock.getHours()*60+clock.getMinutes();
  assert.deepEqual(scan(urgent,{urgent:false}),[]);
  assert.deepEqual(scan(urgent,{quietStart:at,quietEnd:(at+30)%1440}),[]);
  assert.deepEqual(scan(urgent,{sceneReminders:{work:'none'}}),[]);
  assert.deepEqual(scan(urgent,{sceneReminders:{life:'none'}}),[]);
  assert.deepEqual(events.list(owner),[]);
  const [notice]=scan(urgent,{sceneReminders:{life:'urgent'}});
  assert.equal(notice.priority,'urgent');
  assert.doesNotMatch(JSON.stringify(notice),/家庭私事|内部演示|私人时间|内部进度/);
  assert.deepEqual(notice.conflict?.slots,pair.map(x=>({start:x.at,end:x.validUntil,source:x.scene})));
});

test('a priority upgrade replaces one card, and stale, duplicate and foreign decisions cannot settle it',t=>{
  const {events,scan,prefs,db}=fixture(t);
  const [first]=scan(start);
  assert.equal(first.priority,'important');
  events.mark(owner,first.id);
  const now=start+20*minute;
  const [current]=scan(now);
  assert.equal(current.id,first.id);
  assert.equal(current.priority,'urgent');
  assert.equal(events.list(owner).length,1);
  assert.equal(events.list(owner)[0].read,false);
  assert.deepEqual(scan(now),[]);
  const version=current.conflict!.version;
  assert.throws(()=>events.decide('other',current.id,version,'draft',prefs,now));
  assert.throws(()=>events.decide(owner,current.id,first.conflict!.version,'manual',prefs,now));
  events.decide(owner,current.id,version,'manual',prefs,now);
  assert.throws(()=>events.decide(owner,current.id,version,'draft',prefs,now));
  assert.deepEqual(scan(now+minute),[]);
  const reopened=new CompanionEvents(db).list(owner,prefs);
  assert.equal(reopened[0].conflict?.decision,'manual');
  assert.equal(reopened[0].read,true);
});

test('snooze requires a future slot, rescan and grant; a draft suppresses further escalation',t=>{
  const {events,scan,prefs,db}=fixture(t);
  const [first]=scan(start);
  const conflict=first.conflict!;
  assert.throws(()=>events.decide(owner,first.id,conflict.version,'manual',prefs,conflict.until));
  assert.throws(()=>events.decide(owner,first.id,conflict.version,'snooze',prefs,conflict.until-10*minute));
  const at=events.decide(owner,first.id,conflict.version,'snooze',prefs,start)!;
  assert.equal(at,start+10*minute);
  assert.equal(new CompanionEvents(db).nextReminder(owner,start),at);
  assert.deepEqual(scan(at-1),[]);
  assert.deepEqual(events.recordConflicts(owner,[],prefs,at),[]);
  assert.deepEqual(scan(at,{important:false}),[]);
  const [again]=scan(at);
  assert.equal(again.id,first.id);
  assert.equal(events.nextReminder(owner,at),undefined);
  assert.throws(()=>events.decide(owner,first.id,conflict.version,'manual',prefs,at));
  events.decide(owner,again.id,again.conflict!.version,'draft',prefs,at);
  assert.deepEqual(scan(start+20*minute),[]);
  assert.equal(events.list(owner)[0].conflict?.decision,'draft');
});

test('revoked and replaced source grants hide both times and invalidate pending actions',t=>{
  const {policy,events,scan}=fixture(t);
  const [first]=scan(start);
  policy.source(owner,'calendar',false,'');
  const revoked=policy.get(owner);
  assert.deepEqual(events.list(owner,revoked),[]);
  assert.throws(()=>events.decide(owner,first.id,first.conflict!.version,'draft',revoked,start));
  policy.source(owner,'calendar',true,'隔离样例',true);
  const next=policy.get(owner);
  assert.deepEqual(events.list(owner,next),[]);
  events.setBinding(owner,'calendar','new',next);
  assert.deepEqual(events.list(owner),[]);
});
