import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureDeliveryVersion, compareDeliveryVersions } from '../src/pi/delivery-evidence';
import type { BatchObservation } from './pi-durable-batch-runner';

const runner = fileURLToPath(new URL('./pi-durable-batch-runner.ts', import.meta.url));
const paths = Array.from({ length: 20 }, (_, i) => 'part-' + String(i + 1).padStart(2, '0') + '.json');
const indices = paths.map((_, i) => i + 1);
const evidence = process.env.FRIEND_B02_EVIDENCE_DIR;
const cases = ['unchanged', 'replaced', 'changed-after-rollup', 'invalid', 'same-bytes', 'root-replaced',
  'moved', 'new-fields', 'subset', 'other-session', 'owner-lost', 'revoked', 'review-whitelist',
  'mid-read-revocation', 'reassigned', 'older-parser', 'unversioned', 'corrupt',
  'other-run', 'new-authority', 'mid-read-owner', 'byte-proof'] as const;

function invoke(dir: string, scenario: string, step: 'interrupt' | 'first' | 'second') {
  const child = spawnSync(process.execPath, ['--import', 'tsx', runner, dir, scenario, step], {
    env: { HOME: dir, PATH: process.env.PATH }, timeout: 30_000, encoding: 'utf8',
  });
  if (child.error) throw child.error;
  writeFileSync(join(dir, step + '.exit.json'), JSON.stringify({ status: child.status, signal: child.signal }), { flag: 'wx' });
  if (step === 'interrupt') assert.equal(child.signal, 'SIGKILL', child.stderr);
  else assert.equal(child.status, 0, child.stderr);
  if (evidence) cpSync(join(dir, 'profile'), join(dir, 'db-' + step), { recursive: true });
  const data: BatchObservation = JSON.parse(readFileSync(join(dir, step + '.json'), 'utf8'));
  assert.equal(data.integrity, 'ok');
  assert.equal(data.attemptedModel, 0);
  return data;
}

function metrics(o: BatchObservation) {
  return { step: o.step, denied: o.denied, reads: o.reads.length, parses: o.sourceParses.length,
    cacheWrites: o.cacheWrites.length, itemWrites: o.itemWrites.length, totals: o.result?.totals,
    permissionChecks: o.permissionChecks, progress: o.progress, current: o.current, priorCurrent: o.priorCurrent };
}

for (const scenario of cases) test('B02 review batch / ' + scenario, t => {
  const dir = realpathSync.native(mkdtempSync(join(evidence ?? tmpdir(), 'batch-' + scenario + '-')));
  if (!evidence) t.after(() => rmSync(dir, { recursive: true, force: true }));
  let workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  const body = (i: number, amount = i) => JSON.stringify({ item: i, amount, units: i * 2, surcharge: i * 3 });
  for (const [index, path] of paths.entries()) writeFileSync(join(workspace, path), body(index + 1));
  const file = () => join(workspace, paths[4]);
  const replace = (data: string | Buffer) => {
    writeFileSync(file() + '.new', data);
    renameSync(file() + '.new', file());
  };
  // Independent evidence capture. These fixture reads never enter the subprocess counters.
  const version = () => captureDeliveryVersion(workspace, paths);
  const original = version();
  assert.equal(original.files.length, 20);
  const crash = invoke(dir, scenario, 'interrupt');
  assert.equal(crash.next, 13);
  assert.deepEqual(crash.sourceParses, scenario === 'byte-proof' ? [] : indices.slice(0, 12));
  assert.equal(crash.itemWrites.length, 12);
  if (scenario === 'same-bytes') replace(readFileSync(file()));
  if (scenario === 'replaced') replace(body(5, 505));
  if (scenario === 'invalid') replace('{"item":5,');
  if (scenario === 'root-replaced') {
    renameSync(workspace, workspace + '-original');
    cpSync(workspace + '-original', workspace, { recursive: true });
  }
  if (scenario === 'moved') {
    const moved = join(dir, 'moved');
    renameSync(workspace, moved);
    workspace = moved;
  }
  const beforeFirst = version();
  const first = invoke(dir, scenario, 'first');
  assert.ok(compareDeliveryVersions(beforeFirst, version()), 'the checkpoint operation must be read-only');
  if (scenario === 'changed-after-rollup') replace(body(5, 505));
  const beforeSecond = version();
  const second = invoke(dir, scenario, 'second');
  assert.ok(compareDeliveryVersions(beforeSecond, version()), 'a repeated read must not change project files');
  const observations = [crash, first, second];
  const summary = { scenario, metrics: observations.map(metrics), versionChanged: [
    !compareDeliveryVersions(original, beforeFirst), !compareDeliveryVersions(beforeFirst, beforeSecond)] };
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(join(dir, 'versions.json'), JSON.stringify([original, beforeFirst, beforeSecond].map(v =>
    ({ key: v.key, files: v.files.map(({ identity, sha256, size }) => ({ identity, sha256, size })) })), null, 2));
  t.diagnostic(JSON.stringify(summary));
  assert.equal(new Set(observations.map(o => o.pid)).size, 3);
  assert.deepEqual(first.previous, crash.after);
  assert.deepEqual(second.previous, first.after);
  for (const [item, reference] of [[crash, original], [first, beforeFirst], [second, beforeSecond]] as const)
    for (const read of item.reads) assert.equal(read.sha256, reference.files[read.index - 1].sha256);

  if (['owner-lost', 'revoked', 'review-whitelist', 'root-replaced', 'mid-read-revocation', 'mid-read-owner', 'invalid'].includes(scenario)) {
    for (const item of [first, second]) {
      const expected = scenario === 'invalid' ? 5 : scenario.startsWith('mid-read-') ? 1 : 0;
      assert.equal(item.reads.length, expected);
      assert.equal(item.denied, true);
      assert.equal(item.current, false);
      assert.equal(item.result, undefined);
      assert.equal(item.cacheWrites.length + item.itemWrites.length, 0);
      if (scenario === 'invalid') assert.deepEqual(item.progress, { finished: 11, total: 20 });
    }
    return;
  }
  const fresh = ['new-fields', 'moved', 'other-session', 'reassigned', 'older-parser',
    'unversioned', 'other-run', 'new-authority'].includes(scenario);
  const reparsed = ['replaced', 'same-bytes', 'corrupt'].includes(scenario);
  const expectedFirst = fresh ? indices : [...(reparsed ? [5] : []), ...indices.slice(12)];
  const expectedSecond = scenario === 'changed-after-rollup' ? [5] : [];
  assert.equal(second.priorCurrent, scenario !== 'changed-after-rollup');
  for (const [item, expected] of [[first, expectedFirst], [second, expectedSecond]] as const) {
    assert.ok(item.result && item.current);
    assert.deepEqual(item.reads.map(r => r.index), indices);
    assert.deepEqual(item.progress, { finished: 20, total: 20 });
    const changed = scenario === 'replaced' || (item === second && scenario === 'changed-after-rollup');
    const amount = changed ? 710 : 210;
    const fields: Record<string, number> = scenario === 'new-fields' ? { surcharge: 630 }
      : scenario === 'subset' ? { amount } : { amount, units: 420 };
    assert.deepEqual(item.result.totals, scenario === 'byte-proof' ? undefined : { fields });
    assert.deepEqual(item.sourceParses, scenario === 'byte-proof' ? [] : expected);
    assert.equal(item.cacheWrites.length, scenario === 'byte-proof' ? 0 : expected.length);
    assert.equal(item.result.reused, 20 - expected.length);
    assert.equal(item.result.processed, expected.length);
  }
  if (scenario === 'unchanged' || scenario === 'byte-proof') {
    assert.equal(first.itemWrites.length, 8);
    assert.equal(second.itemWrites.length, 0);
  }
  assert.equal(first.result!.digest === second.result!.digest, scenario !== 'changed-after-rollup');
});
