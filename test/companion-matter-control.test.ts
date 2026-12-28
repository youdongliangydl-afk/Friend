import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { active } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { authorizesMatterControl } from '../src/pi/matter-control';
import { PersonalDeliveryStore } from '../src/pi/personal-delivery';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

test('whole-matter control persists, pauses scoped schedules and workers, and preserves published delivery', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-matter-control-')));
  const workspace = join(base, 'project');
  mkdirSync(workspace);
  const file = join(workspace, 'verified.txt');
  writeFileSync(file, 'stays here');
  const settings: Settings = {profiles:[{id:'fixture',model:'fixture',active:true,baseUrl:'',locked:false}],
    permission:'ask',defaultMode:'steer',webProvider:'duckduckgo',webConfigured:false};
  const host = new PiHost(join(base, 'profile'), '', {
    get: () => settings, model: () => {throw Error('unexpected model call');},
    web: () => ({provider:'duckduckgo'}),
  }, () => {});
  const { catalog } = host;
  const { db } = catalog;
  const owner = host.create({kind:'assistant',title:'个人助理'});
  let now = Date.now();
  const schedule = new PiSchedule(db, () => now);
  db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
  const matterId = randomUUID();
  function seed(matter: string) {
    const id = randomUUID();
    const work = host.create({kind:'task',taskId:id,workspace});
    const record: Assignment = {id,matterId:matter,delegationId:randomUUID(),sessionId:work.id,workspace,
      topic:'行业简报',title:'核对文件',goal:'合成数据',status:'done',summary:'完成',created:now,updated:now,
      takeover:false,authority:0,revisions:0,files:[{path:'verified.txt',sessionId:work.id,at:now}],runs:[]};
    db.prepare('INSERT INTO assignments VALUES(?,?)').run(id,JSON.stringify(record));
    schedule.set(id,{kind:'interval',everyMinutes:5});
    return {work,record};
  }
  const first = seed(matterId), second = seed(matterId), other = seed(randomUUID());
  schedule.pause(second.record.id);
  const child = host.create({kind:'chat',parentId:first.work.id,workspace});
  const agents = {
    activeChildren: (id:string) => id===first.work.id && active(child) ? [child.id] : [],
    childIds: () => new Set([child.id]),
    interruptChildren: () => {},
    delegatedTask: (id:string) => id===child.id ? first.work : undefined,
  };
  let manager = new Manager(host,schedule,agents,() => now);
  t.after(async () => {manager.close();await host.close();rmSync(base,{recursive:true,force:true});});
  const reports = new PersonalDeliveryStore(db);
  reports.publish(owner.id, first.record.delegationId, now, [{taskId:first.record.id, matterId,
    sessionId:first.work.id, runId:randomUUID(),title:'旧报告',summary:'已交付',files:first.record.files,readSources:[]}]);
  for (const session of [first.work, child, other.work]) {
    session.status = 'running';
    catalog.save(session);
  }
  const stopped: string[] = [];
  t.mock.method(host,'stop',(id:string) => {
    stopped.push(id);
    const s = catalog.get(id);
    if (active(s)) {
      s.status = 'interrupted';
      catalog.save(s);
    }
  });
  const release = manager.controlMatter(owner.id,matterId,'pause',0);
  assert.equal(release.phase,'paused');
  assert.ok(stopped.includes(child.id) && stopped.includes(first.work.id) && stopped.includes(second.work.id));
  assert.ok(!stopped.includes(other.work.id));
  assert.equal(manager.matterExecutionAllowed(child),false);
  assert.equal(manager.matterExecutionAllowed(other.work),true);
  assert.ok(schedule.describe(first.record.id)?.paused);
  now += 20 * 60_000;
  assert.ok(schedule.tick().runs.every(run => run.taskId!==first.record.id && run.taskId!==second.record.id));
  assert.throws(() => manager.control({type:'task',taskId:first.record.id,op:'retry'}), /整个事项/);
  manager.close();
  manager = new Manager(host,schedule,agents,() => now);
  assert.ok(manager.list().filter(task=>task.matterId===matterId).every(task=>task.matterControl?.phase==='paused'));
  assert.throws(() => manager.controlMatter(owner.id,matterId,'resume',0), /已变化/);
  db.prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)').run('uncertain',child.id,'call','test',now);
  assert.throws(() => manager.controlMatter(owner.id,matterId,'resume',1), /待核实/);
  db.prepare('DELETE FROM external_calls WHERE id=?').run('uncertain');
  const continued = manager.controlMatter(owner.id,matterId,'resume',1);
  assert.equal(continued.phase,'active');
  assert.ok(continued.next && continued.next > now);
  assert.equal(schedule.describe(first.record.id)?.paused,false);
  assert.equal(schedule.describe(second.record.id)?.paused,true);
  assert.equal(manager.controlMatter(owner.id,matterId,'cancel',2).phase,'cancelled');
  assert.throws(() => manager.controlMatter(owner.id,matterId,'resume',3), /已变化/);
  assert.ok(manager.personalFeedback(owner)?.reports.some(report => report.items[0].title==='旧报告'));
  assert.equal(readFileSync(file,'utf8'),'stays here');
  assert.equal(catalog.get(first.work.id).kind,'task');
});

test('whole-matter model control verb requires explicit intent', () => {
  assert.equal(authorizesMatterControl('先把每周行业简报暂停吧。','pause'),true);
  assert.equal(authorizesMatterControl('请恢复跟进。','resume'),true);
  assert.equal(authorizesMatterControl('请取消整个事项。','cancel'),true);
  assert.equal(authorizesMatterControl('请不要取消这个事项','cancel'),false);
  assert.equal(authorizesMatterControl('不能恢复这个事项','resume'),false);
  assert.equal(authorizesMatterControl('do not cancel this','cancel'),false);
  for (const text of ['先别暂停', '假如要暂停怎么办', '「请暂停」', '请问暂停之后的时间', '先暂停再恢复']) {
    assert.equal(authorizesMatterControl(text,'pause'),false);
  }
});
