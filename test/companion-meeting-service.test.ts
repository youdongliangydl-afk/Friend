import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompanionCommand, MeetingInput } from '../src/pi/companion-contract';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-meeting-service-')));
  const settings: Settings = {
    profiles: [], defaultMode: 'followUp', permission: 'ask', webProvider: 'none', webConfigured: false,
  };
  const host = new PiHost(root, '', {
    get: () => settings, model: () => { throw Error('No model configured'); }, web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const owner = host.create({ kind: 'assistant' }).id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => false, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => undefined,
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  const run = (command: CompanionCommand) => service.command({ owner, command, revision: service.policy.revision(owner) });
  const day = new Date(Date.now()+3*86_400_000).toISOString().slice(0,10);
  const meeting: MeetingInput = { day, duration:120, parties:[
    { name:'林岚',role:'场地',quote:'场地 14:00 到 16:00 有空。' },
    { name:'周宁',role:'领读',quote:'14:30 至 16:30 可以。' },
    { name:'陈禾',role:'签到',quote:'14:00 至 17:00 都在。' },
  ] };
  const deadline=Date.now()+3600_000;
  const create = (input: MeetingInput, anchor = randomUUID()) => run({
    op:'watchCreate', title:'帮我对一下林岚、周宁和陈禾的时间，争取把读书会定下来。',
    anchor, deadline, targets:[], meeting: input,
  });
  return { host, service, owner, run, create, meeting };
}

test('Personal reconciles three pasted replies locally, refuses dispatch and updates only the original meeting', async t => {
  const { host, service, owner, run, create, meeting } = setup(t);
  const anchor = randomUUID();
  const start = await create(meeting, anchor);
  const first = start.watches!.find(w=>w.anchor===anchor)!;
  assert.equal(first.meeting?.status,'conflict');
  assert.equal(first.meeting?.gap,30);
  assert.equal(first.meeting?.askId,first.meeting?.parties[0].id);
  assert.ok(first.meeting?.body && !/周宁|陈禾|预订成功/.test(first.meeting.body));
  assert.ok(!first.meeting?.deliverable);
  assert.equal(start.prefs.proactive,false);
  assert.equal((await create(meeting,anchor)).watches!.length,1);
  await assert.rejects(create({...meeting,duration:90},anchor));
  const other = (await create(meeting)).watches!.find(w=>w.anchor!==anchor)!;
  const location={anchor:'meeting:'+first.id,version:0};
  const draft={op:'outgoingInquiry' as const, location, revision:String(first.version),body:first.meeting.body,review:true};
  await assert.rejects(run(draft));
  const update={op:'watchUpdate' as const,action:'reply' as const,id:first.id,version:first.version,
    partyId:first.meeting.parties[0].id,quote:'场地现在 14:00 到 16:30 有空。'};
  await assert.rejects(run({...update,partyId:randomUUID()}));
  const next=await run(update);
  const updated=next.watches!.find(w=>w.id===first.id)!;
  assert.equal(updated.meeting?.status,'aligned');
  assert.ok(!updated.meeting?.askId && !updated.meeting?.body);
  assert.equal(next.watches!.find(w=>w.id===other.id)?.meeting?.status,'conflict');
  await assert.rejects(run(update));
  await assert.rejects(run(draft));
  assert.equal((await run({op:'view'})).outgoing?.preview,undefined);
  assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM pi_companion_outgoing').get()!.n,0);
  assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM pi_companion_preparation_jobs').get()!.n,0);
  assert.equal(service.watches.list(owner).length,2);
});

test('Stopping a local meeting rejects late replies, stale edits and a forged automatic recipient', async t => {
  const { run,create,meeting }=setup(t);
  const first=(await create(meeting)).watches![0];
  const item={op:'watchUpdate' as const,id:first.id,version:first.version};
  const stopped=(await run({...item,action:'stop'})).watches![0];
  assert.equal(stopped.state,'stopped');
  for(const version of [first.version,stopped.version]) {
    await assert.rejects(run({...item,version,action:'reply',partyId:first.meeting!.parties[0].id,quote:'14:00 到 17:00 有空'}));
  }
  await assert.rejects(create({...meeting,parties:[{...meeting.parties[0],target:{kind:'lark',object:'oc_fakechat',filter:'读书会'},sender:'ou_person'},...meeting.parties.slice(1)]}));
  assert.equal((await run({op:'view'})).watches!.length,1);
});
