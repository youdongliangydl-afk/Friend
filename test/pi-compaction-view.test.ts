import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompactionEntry, CustomEntry, SessionEntry } from '@earendil-works/pi-coding-agent';
import { latestCompaction, readHistoryView, readTranscript } from '../src/pi/engine-history';

const firstAt = '2026-09-01T08:30:00.000Z';
const secondAt = '2026-09-01T09:45:12.345Z';

function compaction(
  id: string,
  parentId: string | null,
  summary: string,
  timestamp = firstAt,
): CompactionEntry {
  return { type: 'compaction', id, parentId, timestamp, summary, firstKeptEntryId: 'root', tokensBefore: 10 };
}

function marker(id: string, parentId: string | null, data: unknown): CustomEntry {
  return {
    type: 'custom',
    id,
    parentId,
    timestamp: firstAt,
    customType: 'forest-compaction',
    data,
  };
}

function seed(id: string, parentId: string | null): CustomEntry {
  return { type: 'custom', id, parentId, timestamp: firstAt, customType: 'seed', data: {} };
}

function transcript(t: TestContext, rows: SessionEntry[]) {
  const dir = mkdtempSync(join(tmpdir(), 'forest-compaction-view-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture_history.jsonl');
  const header = { type: 'session', version: 3, id: 'history', timestamp: firstAt, cwd: dir };
  writeFileSync(file, [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n');
  return { dir, file };
}

test('latestCompaction takes the last compaction and its own following forest-compaction marker', (t) => {
  const rows: SessionEntry[] = [
    seed('root', null),
    compaction('c1', 'root', 'first summary'),
    marker('m1', 'c1', { compactionId: 'c1', reason: 'manual' }),
    compaction('c2', 'm1', 'second summary', secondAt),
    // A later marker that points at the previous compaction must not relabel the newest one.
    marker('stale', 'c2', { compactionId: 'c1', reason: 'manual' }),
    marker('m2', 'stale', { compactionId: 'c2', reason: 'threshold' }),
  ];
  const { dir, file } = transcript(t, rows);
  const { branch } = readTranscript(file, dir, dir, 'history');
  assert.deepEqual(latestCompaction(branch), {
    at: Date.parse(secondAt),
    reason: 'threshold',
    summary: 'second summary',
  });
  assert.deepEqual(readHistoryView(file, dir, dir, 'history').compaction, latestCompaction(branch));
});

test('missing, malformed or old reason markers do not crash and leave reason undefined', (t) => {
  const legacy = transcript(t, [seed('root', null), compaction('c1', 'root', 'legacy summary')]);
  const legacyBranch = readTranscript(legacy.file, legacy.dir, legacy.dir, 'history').branch;
  const legacyInfo = latestCompaction(legacyBranch);
  assert.deepEqual(legacyInfo, { at: Date.parse(firstAt), summary: 'legacy summary' });
  assert.deepEqual(Object.keys(legacyInfo!), ['at', 'summary']);
  assert.equal(readHistoryView(legacy.file, legacy.dir, legacy.dir, 'history').compaction?.reason, undefined);

  const malformed = transcript(t, [
    seed('root', null),
    compaction('c1', 'root', 'malformed marker summary'),
    marker('bad-reason', 'c1', { compactionId: 'c1', reason: 'unknown' }),
    marker('string-data', 'bad-reason', 'not-an-object'),
    marker('no-data', 'string-data', undefined),
  ]);
  const malformedView = readHistoryView(malformed.file, malformed.dir, malformed.dir, 'history');
  assert.deepEqual(malformedView.compaction, {
    at: Date.parse(firstAt),
    summary: 'malformed marker summary',
  });

  const invalidTime = latestCompaction([compaction('c9', null, 'invalid timestamp', 'not-a-date')]);
  assert.equal(invalidTime?.at, 0);
  assert.equal(invalidTime?.reason, undefined);
  assert.equal(latestCompaction([]), undefined);
  assert.equal(
    latestCompaction([seed('root', null)]),
    undefined,
    'a marker without a compaction entry must not invent a card',
  );
});

test('latestCompaction only reads the selected branch and ignores abandoned compactions', (t) => {
  const rows: SessionEntry[] = [
    seed('root', null),
    compaction('abandoned', 'root', 'abandoned summary'),
    marker('abandoned-marker', 'abandoned', { compactionId: 'abandoned', reason: 'manual' }),
    // The leaf returns to root, so the compaction above is not on the active branch.
    seed('leaf', 'root'),
  ];
  const { dir, file } = transcript(t, rows);
  const { branch } = readTranscript(file, dir, dir, 'history');
  assert.deepEqual(
    branch.map((entry) => entry.id),
    ['root', 'leaf'],
  );
  assert.equal(latestCompaction(branch), undefined);
  assert.equal(readHistoryView(file, dir, dir, 'history').compaction, undefined);
});
