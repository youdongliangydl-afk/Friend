import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { projectMatters, readPortableMatter } from '../src/pi/companion-data-archive';
import { archiveDeliveryVersion, captureDeliveryVersion } from '../src/pi/delivery-evidence';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Task } from '../src/pi/shared';

test('migration freezes each receipt independently of a later edit and checks its owning task', t => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'friend-migration-')));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(workspace, {recursive:true, force:true}); });
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('work')");
  const task: Task = {
    id:'task', sessionId:'work', matterId:'matter', delegationId:'delegation', workspace, topic:'研究',
    title:'费用表', goal:'核对总额', status:'done', summary:'完成', created:10, updated:25,
    takeover:false, pending:[], files:[], runs:[],
  };
  const reports: PersonalDeliveryReport[] = [1, 2].map(version => {
    writeFileSync(join(workspace, 'report.md'), '第' + version + '版 confidential');
    const actor = {taskId:task.id, sessionId:task.sessionId, runId:'run' + version};
    const scope = {deliveryId:'delivery', version, requirement:task.goal};
    const files = archiveDeliveryVersion(db, scope, actor, captureDeliveryVersion(workspace, ['report.md']));
    task.files = files;
    return {id:'report' + version, delegationId:'delegate' + version, at:20 + version, items:[{
      ...actor, matterId:task.matterId, title:task.title, summary:'第' + version + '次交付', files, readSources:[],
      delivery:{id:scope.deliveryId, version, role:'build', required:[], excluded:[], priority:[], retained:0},
    }]};
  });
  writeFileSync(join(workspace, 'report.md'), 'unsubmitted draft');
  const redact = (value:string) => value.replaceAll('confidential','[已脱敏]');
  const [result] = projectMatters(db, 'owner', {matters:[], tasks:[task], reports}, redact);
  const restored = readPortableMatter(JSON.parse(JSON.stringify(result)), redact);
  assert.deepEqual(restored.reports.map(row => row.files?.[0].body), ['第1版 [已脱敏]', '第2版 [已脱敏]']);
  assert.deepEqual(restored.reports.map(row => row.version), [1, 2]);
  assert.deepEqual(restored.reports.map(row => row.files?.[0].version), reports.map(row => row.items[0].files[0].version));
  assert.equal(restored.tasks[0].files[0].body, '第2版 [已脱敏]');
  assert.doesNotMatch(JSON.stringify(restored), /unsubmitted draft|confidential/);
  reports[0].items[0].sessionId = 'different-work';
  reports[1].items[0].taskId = 'different-task';
  const [unlinked] = projectMatters(db, 'owner', {matters:[], tasks:[task], reports}, redact);
  assert.ok(unlinked.reports.every(row => !row.files));
  assert.throws(() => readPortableMatter({...restored, reports:[{...restored.reports[0], version:-1}]}, redact), /备份格式无效/);
  const legacy = {at:1, title:'旧回执', summary:'仅有摘要'};
  assert.deepEqual(readPortableMatter({...restored, reports:[legacy]}, redact).reports, [legacy]);
});
