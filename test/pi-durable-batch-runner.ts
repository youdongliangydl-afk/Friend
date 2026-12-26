import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PiHost } from '../src/pi/host';
import {
  installReviewBatch, reviewBatchCurrent, reviewBatchProgress, verifyReviewBatch,
  type ReviewBatchInput, type ReviewBatchResult,
} from '../src/pi/review-batch';
import { recoveryReviewTools } from '../src/pi/review-interruption';
import { WorkspaceFiles } from '../src/tools/files';

const [dir, scenario, step] = process.argv.slice(2);
assert.ok(dir && scenario && ['interrupt', 'first', 'second'].includes(step));
const startedAt = Date.now();
const initial = step === 'interrupt';
const paths = Array.from({ length: 20 }, (_, i) => 'part-' + String(i + 1).padStart(2, '0') + '.json');
const workspace = join(dir, !initial && scenario === 'moved' ? 'moved' : 'workspace');
const settings = {
  profiles: [], permission: 'ask' as const, defaultMode: 'steer' as const,
  webConfigured: false, webProvider: 'duckduckgo' as const,
};
let attemptedModel = 0;
const host = new PiHost(join(dir, 'profile'), '', {
  get: () => settings,
  model: () => { attemptedModel++; throw Error('No models in this probe'); },
  web: () => ({ provider: 'duckduckgo' }),
}, () => {});
const { catalog } = host;
const { db } = catalog;
installReviewBatch(db);
const changed = (name: string) => !initial && scenario === name;
const taskId = changed('other-session') ? 'work-2' : 'work-1';
const s = [...catalog.sessions.values()].find(session => session.taskId === taskId) ??
  catalog.create(settings, { workspace, taskId, kind: 'task' });
const atOpen = s.status;
if (initial || s.workspace !== workspace || !s.agentMode) {
  s.workspace = workspace;
  s.agentMode = 'ptc';
  s.status = 'running';
  catalog.save(s);
}
const fields = changed('new-fields') ? ['surcharge'] : changed('subset') ? ['amount'] : ['amount', 'units'];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const cache = () => db.prepare(`SELECT params,sha256,result,path FROM ptc_checkpoints ORDER BY root,path,params`)
  .all().map(row => ({ params: row.params, sha256: row.sha256, value: hash(String(row.result)), key: hash(String(row.path)) }));
const previous = cache();
const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
assert.equal(integrity, 'ok');
if (step === 'first' && scenario === 'unversioned') {
  // A pre-upgrade database with only unbound PTC rows cannot establish a review grant.
  db.exec('DELETE FROM pi_review_batch_items; DELETE FROM pi_review_batches');
  for (const path of paths.slice(0, 12))
    db.prepare('UPDATE ptc_checkpoints SET root=?,path=? WHERE path=?').run(workspace, path, hash(path));
}
if (step === 'first' && scenario === 'older-parser')
  db.prepare("UPDATE ptc_checkpoints SET result=json_set(result,'$.payload',json_set(json_extract(result,'$.payload'),'$.value.amount',1005)) WHERE path=?").run(hash(paths[4]));
if (step === 'first' && scenario === 'corrupt')
  db.prepare("UPDATE ptc_checkpoints SET result='{' WHERE path=?").run(hash(paths[4]));
const requestedOwner = changed('reassigned') ? 'personal-B' : 'personal-A';
let currentOwner = changed('owner-lost') ? 'other' : requestedOwner;
let permitted = !changed('revoked');
let permissionChecks = 0;
const input: ReviewBatchInput = {
  owner: requestedOwner, delegationId: 'delegation', taskId,
  runId: changed('other-run') ? 'execution-2' : 'execution-1', sessionId: s.id,
  authority: changed('moved') || changed('new-authority') ? 2 : 1, workspace, paths,
  allowed() {
    permissionChecks++;
    return permitted && currentOwner === requestedOwner && catalog.sessions.get(s.id) === s && !s.takeover;
  },
  parserVersion: changed('older-parser') ? 2 : 1,
  projection: scenario === 'byte-proof' ? undefined : { fields },
};
const progress = () => reviewBatchProgress(db, input);
const original = progress();
const prior = db.prepare('SELECT digest FROM pi_review_batches WHERE digest IS NOT NULL').get()?.digest;
const priorCurrent = typeof prior === 'string' && reviewBatchCurrent(db, input, prior);
const rows = () => db.prepare('SELECT scope,item,version,proof FROM pi_review_batch_items ORDER BY scope,item').all();
const reads: { index: number; sha256: string }[] = [];
const sourceParses: number[] = [];
const contentIndex = new Map<string, number>();
const itemWrites: string[] = [];
const cacheWrites: string[] = [];
db.function('item_written', (id) => { itemWrites.push(String(id)); return null; });
db.function('cache_written', (id) => { cacheWrites.push(String(id)); return null; });
for (const operation of ['INSERT', 'UPDATE']) db.exec(`
  CREATE TEMP TRIGGER item_${operation} AFTER ${operation} ON pi_review_batch_items
    BEGIN SELECT item_written(NEW.item); END;
  CREATE TEMP TRIGGER cache_${operation} AFTER ${operation} ON ptc_checkpoints
    BEGIN SELECT cache_written(NEW.sha256); END;
`);
const audit = () => ({
  pid: process.pid, startedAt, at: Date.now(), scenario, step, integrity, sid: s.id, taskId, atOpen,
  owner: input.owner, authority: input.authority, runId: input.runId, parser: input.parserVersion,
  attemptedModel, permissionChecks, reads, sourceParses, cacheWrites, itemWrites, previous, after: cache(),
  rows: rows(), progress: progress(), original, priorCurrent, permitted,
});
const save = (value: unknown) =>
  writeFileSync(join(dir, step + '.json'), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const originalRead = WorkspaceFiles.prototype.readVersionedSnapshot;
const originalParse = JSON.parse;
// Probes live only in this child. Count actual safe reads, source parses and
// database writes separately, without relying on the API's reported reuse count.
WorkspaceFiles.prototype.readVersionedSnapshot = function(path, limit) {
  if (initial && reads.length === 12) {
    const proof = audit();
    assert.equal(db.isTransaction, false);
    assert.deepEqual(proof.progress, { finished: 12, total: 20 });
    assert.equal(proof.rows.length, 12);
    assert.equal(proof.itemWrites.length, 12);
    assert.equal(proof.cacheWrites.length, input.projection ? 12 : 0);
    assert.equal(sourceParses.length, input.projection ? 12 : 0);
    save({ ...proof, barrier: '12 committed, before 13th read', next: paths.indexOf(path) + 1 });
    process.kill(process.pid, 'SIGKILL');
    throw Error('SIGKILL did not stop the fixture');
  }
  const item = originalRead.call(this, path, limit);
  const index = paths.indexOf(item.path) + 1;
  contentIndex.set(item.bytes.toString('utf8'), index);
  reads.push({ index, sha256: item.hash });
  if (reads.length === 1 && changed('mid-read-revocation')) permitted = false;
  if (reads.length === 1 && changed('mid-read-owner')) currentOwner = 'other';
  return item;
};
JSON.parse = function(text, reviver) {
  const index = contentIndex.get(text);
  if (index) sourceParses.push(index);
  return originalParse(text, reviver);
};

let result: ReviewBatchResult | undefined;
let denied = false;
try {
  if (changed('review-whitelist')) {
    assert.deepEqual([...recoveryReviewTools].sort(), ['task_inspect', 'task_review']);
    denied = !recoveryReviewTools.has('ptc_checkpoint');
  } else {
    result = await verifyReviewBatch(db, input, AbortSignal.timeout(10_000));
  }
} catch (error) {
  if (!(error instanceof Error) || !/分项核验未完成|核验范围或当前授权已变化/.test(error.message)) throw error;
  denied = true;
} finally {
  WorkspaceFiles.prototype.readVersionedSnapshot = originalRead;
  JSON.parse = originalParse;
}
const current = !!result && reviewBatchCurrent(db, input, result.digest);
save({ ...audit(), result, current, denied });
await host.close();

export type BatchObservation = ReturnType<typeof audit> & {
  result?: ReviewBatchResult;
  current?: boolean;
  denied?: boolean;
  barrier?: string;
  next?: number;
};
