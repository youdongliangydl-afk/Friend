import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Message } from '../src/pi/shared';
import type { PersonalDeliveryItem } from '../src/pi/personal-delivery';
import { deliveryInputs, loadDeliveryView, sourceText } from '../src/pi/delivery-view';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const source = '项目,件数,单价\n茶,2,45\n花,3,12\n';
function input(id: string, start = 0, end = source.length): Message {
  const file = 'orders.csv',
    hash = digest(source);
  return {
    id,
    entryId: id,
    role: 'tool',
    file,
    tool: 'read',
    outcome: 'ok',
    hash,
    at: 1,
    text: JSON.stringify({
      path: file,
      offset: start,
      size: Buffer.byteLength(source),
      content: source.slice(start, end),
      sha256: hash,
      ...(end < source.length && { nextOffset: end, truncated: true }),
    }),
  };
}
const receipt = (m: Message[]) => new Map(m.map((x) => [x.id, x]));
test('archived read slices require exact byte coverage and receipt identity', () => {
  const a = input('first', 0, 10),
    b = input('last', 10);
  const [pin] = deliveryInputs([a, b], []);
  assert.equal(sourceText(pin, receipt([b, a])), source);
  assert.equal(sourceText(pin, receipt([a])), undefined);
  assert.equal(sourceText(pin, receipt([a, { ...b, text: b.text.replace('花', '水') }])), undefined);
  assert.equal(sourceText({ ...pin, path: 'other.csv' }, receipt([a, b])), undefined);
  assert.equal(sourceText(deliveryInputs([a], [])[0], receipt([a])), undefined);
  for (const m of [
    { ...a, priorWorkspace: true },
    { ...a, running: true },
    { ...a, error: true },
    { ...a, file: '../outside' },
    { ...a, outcome: 'unknown' },
    { ...a, entryId: 'not-first' },
    { ...a, hash: digest('other') },
  ]) {
    assert.deepEqual(
      deliveryInputs([m, b], []).flatMap((p) => sourceText(p, receipt([m, b])) ?? []),
      [],
    );
  }
});
const ref = { reportId: 'r1', taskId: 't1', runId: 'run1' };
const data = '品名,金额\n茶,90\n花,36\n总计,126';
const result: Message = {
  id: 'final',
  entryId: 'final',
  role: 'tool',
  tool: 'write',
  file: 'result.csv',
  applied: true,
  at: 2,
  after: data,
  afterHash: digest(data),
  text: 'ok',
};
const version = {
  path: 'result.csv',
  sessionId: 's',
  version: 'final',
  runId: 'run1',
  at: 2,
  snapshotAvailable: true,
};
const item: PersonalDeliveryItem = {
  taskId: ref.taskId,
  runId: ref.runId,
  matterId: 'm',
  sessionId: 's',
  title: '合计',
  summary: '合计 126',
  files: [version],
  readSources: [],
  inputSources: deliveryInputs([input('entry')], [version]),
};
test('reader binds results to a single published entry and never substitutes an edited file or post-write read', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const messages = [input('entry'), result];
  const bound = () => ({ messages, item, stamp: 's', canRework: true });
  const view = await loadDeliveryView(db, ref, bound);
  assert.equal(view.documents[0].rows.at(-1)?.cells[1], '126');
  assert.equal(view.documents[1].rows[1].cells[0], '茶');
  assert.equal(view.documents[1].sha256, digest(source));
  assert.equal(view.canRework, true);
  for (const m of [
    { ...result, after: 'changed' },
    { ...result, priorWorkspace: true },
    { ...result, error: true },
    { ...result, truncated: true },
    { ...result, running: true },
    { ...result, file: 'other' },
  ]) {
    const v = await loadDeliveryView(db, ref, () => ({ ...bound(), messages: [m] }));
    assert.ok(v.documents.every((doc) => !doc.complete && !doc.rows.length));
  }
  assert.equal(deliveryInputs([{ ...result, file: 'orders.csv' }, input('after')], []).length, 0);
  await assert.rejects(loadDeliveryView(db, ref, () => undefined));
  await assert.rejects(loadDeliveryView(db, { ...ref, runId: ' ' }, bound));
});
test('reader discards an already loaded result after a change of owner, review, or workspace rights', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const reason of ['revoked', 'other-run', 'changed'] as const) {
    let calls = 0;
    const snapshot = { messages: [input('entry'), result], item, stamp: 'live', canRework: false };
    await assert.rejects(
      loadDeliveryView(db, ref, () =>
        ++calls === 1
          ? snapshot
          : reason === 'revoked'
            ? undefined
            : reason === 'other-run'
              ? { ...snapshot, stamp: 'new' }
              : { ...snapshot, item: { ...item, summary: 'changed' } },
      ),
      /不可查看/,
    );
  }
});
test('only a linked prior report in the same matter can supply the comparison', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const current = { ...ref, reportId: 'r2', runId: 'run2' };
  for (const matterId of ['m', 'other']) {
    const v = await loadDeliveryView(db, current, (id) => ({
      item: id.reportId === 'r2' ? { ...item, runId: current.runId, previous: ref } : { ...item, matterId },
      messages: [input('entry'), result],
      stamp: 'one',
      canRework: false,
    }));
    assert.equal(!!v.previous, matterId === 'm');
  }
});

test('batch reads retain each original receipt and reject altered, failed or ambiguous rows', () => {
  const row = (path: string, content: string) => ({
    path,
    content,
    size: Buffer.byteLength(content),
    sha256: digest(content),
    ok: true,
  });
  const items = [
    row('north.md', '甲 12'),
    row('south.csv', source),
    { ok: false, path: 'unknown.csv', error: 'missing' },
  ];
  const batch: Message = {
    id: 'batch',
    entryId: 'batch',
    role: 'tool',
    tool: 'read_batch',
    outcome: 'ok',
    at: 2,
    text: JSON.stringify({ items, succeeded: 2, failed: 1 }),
  };
  const pins = deliveryInputs([batch], []);
  assert.deepEqual(
    pins.map((x) => x.path),
    ['north.md', 'south.csv'],
  );
  assert.deepEqual(
    pins.map((pin) => sourceText(pin, receipt([batch]))),
    ['甲 12', source],
  );
  assert.equal(
    sourceText(pins[1], receipt([{ ...batch, text: batch.text.replace('45', '24').replace('花', '草') }])),
    undefined,
  );
  const duplicate = {
    ...batch,
    text: JSON.stringify({ items: [...items, row('north.md', '乙 23')], succeeded: 3, failed: 1 }),
  };
  assert.equal(sourceText(pins[0], receipt([duplicate])), undefined);
  for (const change of [
    { tool: 'codemode' },
    { priorWorkspace: true },
    { error: true },
    { truncated: true },
    { running: true },
    { outcome: 'cancelled' },
  ]) {
    assert.deepEqual(deliveryInputs([{ ...batch, ...change }], []), []);
  }
});

test('nested input needs original trusted receipt, unchanged grant, object, and content', async (t) => {
  const { mkdtempSync, realpathSync, writeFileSync, renameSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { WorkspaceFiles } = await import('../src/tools/files');
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'reader-check-')));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const path = 'orders.csv',
    target = join(workspace, path);
  writeFileSync(target, source);
  const initial = new WorkspaceFiles(workspace).readVersionedSnapshot(path);
  const evidence = {
    path,
    sha256: initial.hash,
    size: initial.bytes.length,
    identityHash: digest(initial.identity),
  };
  const msg: Message = {
    id: 'abc',
    entryId: 'abc',
    role: 'tool',
    tool: 'codemode',
    error: false,
    callId: 'test',
    text: 'filtered',
    at: 10,
    batchEvidence: { tool: 'codemode', callId: 'test', files: [evidence] },
  };
  const scope = digest('scope');
  const pins = deliveryInputs([msg], [], scope);
  assert.equal(pins.length, 1);
  assert.deepEqual(deliveryInputs([msg], []), []);
  assert.deepEqual(
    deliveryInputs(
      [{ ...msg, batchEvidence: undefined, text: JSON.stringify(msg.batchEvidence) }],
      [],
      scope,
    ),
    [],
  );
  assert.deepEqual(
    deliveryInputs(
      [
        msg,
        {
          ...msg,
          id: 'xyz',
          entryId: 'xyz',
          batchEvidence: {
            tool: 'codemode',
            callId: 'test',
            files: [{ ...evidence, identityHash: digest('other') }],
          },
        },
      ],
      [],
      scope,
    ),
    [],
  );
  assert.equal(deliveryInputs([input('id'), msg], [], scope)[0].identityHash, undefined);
  const read = async (grant: string | null, receipts = [msg], sources = pins) => {
    const view = await loadDeliveryView(db, ref, () => ({
      item: { ...item, files: [], inputSources: sources },
      messages: receipts,
      stamp: 'ok',
      canRework: false,
      recheck: grant ? { workspace, scope: grant } : undefined,
    }));
    return view.documents[0];
  };
  assert.equal((await read(scope)).complete, true);
  assert.match((await read(scope)).reason ?? '', /未另存/);
  for (const blocked of [
    await read(null),
    await read('another'),
    await read(scope, []),
    await read(scope, [msg, msg]),
    await read(scope, [msg], [{ ...pins[0], version: 'other' }]),
  ]) {
    assert.equal(blocked.complete, false);
    assert.deepEqual(blocked.rows, []);
  }
  writeFileSync(target, source.replace('45', '25'));
  assert.deepEqual((await read(scope)).rows, []);
  renameSync(target, target + '.old');
  writeFileSync(target, source);
  assert.deepEqual((await read(scope)).rows, []);
});
