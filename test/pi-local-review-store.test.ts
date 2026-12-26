import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  LOCAL_REVIEW_LIMITS,
  LocalReviewStore,
  LocalReviewStoreError,
  type LocalReviewErrorCode,
  type LocalReviewOp,
} from '../src/pi/local-review-store';

const OWNER_A = 'owner-a';
const OWNER_B = 'owner-b';
const WORKSPACE_A = '/Users/test/FriendA';
const WORKSPACE_B = '/Users/test/FriendB';
const SESSION_1 = '11111111-1111-4111-8111-111111111111';
const SESSION_2 = '22222222-2222-4222-8222-222222222222';
const SESSION_3 = '33333333-3333-4333-8333-333333333333';
const T0 = 1_800_000_000_000;

let sequence = 0;
const nextOpId = () => `op-${++sequence}`;
const add = (text: string, opId = nextOpId()): LocalReviewOp => ({ opId, type: 'item.add', text });
const setChecked = (itemId: string, checked: boolean, opId = nextOpId()): LocalReviewOp => ({
  opId,
  type: 'item.setChecked',
  itemId,
  checked,
});
const removeItem = (itemId: string, opId = nextOpId()): LocalReviewOp => ({
  opId,
  type: 'item.remove',
  itemId,
});
const bind = (sourceId: string, opId = nextOpId()): LocalReviewOp => ({
  opId,
  type: 'source.bind',
  sourceId,
});
const unbind = (bindingId: string, opId = nextOpId()): LocalReviewOp => ({
  opId,
  type: 'source.unbind',
  bindingId,
});

const hashName = (owner: string) => createHash('sha256').update(owner).digest('hex') + '.json';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-local-review-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = T0;
  const now = () => clock;
  const create = () => new LocalReviewStore(root, now);
  return {
    root,
    store: create(),
    reopen: create,
    advance(ms: number) {
      clock += ms;
    },
    ownersDir: join(root, 'local-review', 'owners'),
    fileFor(owner: string) {
      return join(root, 'local-review', 'owners', hashName(owner));
    },
  };
}

function expectCode(fn: () => unknown, code: LocalReviewErrorCode) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof LocalReviewStoreError, `expected LocalReviewStoreError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

function writeRaw(file: string, content: string | Buffer) {
  writeFileSync(file, content, { mode: 0o600 });
}

function seedOwner(f: ReturnType<typeof fixture>, owner: string) {
  f.store.project(owner, WORKSPACE_A, true);
  f.store.exclude(owner, SESSION_3, true);
  const withItem = f.store.apply(owner, add('保留检查项', 'seed-add'), [SESSION_1, SESSION_2]);
  const withBinding = f.store.apply(owner, bind(SESSION_1, 'seed-bind'), [SESSION_1, SESSION_2]);
  return { itemId: withItem.items[0].id, bindingId: withBinding.bindings[0].id };
}

test('isolates owners and never derives file paths from owner strings', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_A, true), { projects: [WORKSPACE_A], excluded: [] });
  f.store.exclude(OWNER_A, SESSION_1, true);
  f.store.apply(OWNER_A, add('复盘部署脚本'), [SESSION_2]);
  f.store.apply(OWNER_A, bind(SESSION_2), [SESSION_2]);

  assert.deepEqual(f.store.scope(OWNER_B), { projects: [], excluded: [] });
  assert.deepEqual(f.store.view(OWNER_B, [SESSION_1, SESSION_2]), {
    scope: { projects: [], excluded: [] },
    items: [],
    bindings: [],
    revision: 0,
  });

  f.store.apply(OWNER_B, add('B 自己的检查项'), [SESSION_1]);
  const viewA = f.store.view(OWNER_A, [SESSION_2]);
  const viewB = f.reopen().view(OWNER_B, [SESSION_1, SESSION_2]);
  assert.equal(viewA.items.length, 1);
  assert.equal(viewA.items[0].text, '复盘部署脚本');
  assert.equal(viewA.bindings.length, 1);
  assert.equal(viewB.items.length, 1);
  assert.equal(viewB.items[0].text, 'B 自己的检查项');
  assert.equal(viewB.bindings.length, 0);
  assert.notEqual(viewA.items[0].id, viewB.items[0].id);

  // Traversal-looking owner strings are hashed, never used as filesystem paths.
  const hostile = '../../escape';
  f.store.apply(hostile, add('hostile owner item'), []);
  assert.equal(f.store.view(hostile, []).items.length, 1);
  assert.equal(f.store.view('escape', []).items.length, 0);
  const files = readdirSync(f.ownersDir);
  assert.equal(files.length, 3);
  assert.ok(files.every((name) => /^[0-9a-f]{64}\.json$/.test(name)));
  assert.deepEqual(readdirSync(f.root), ['local-review']);
  assert.equal(existsSync(join(f.root, 'escape')), false);
});

test('persists checklist edits across restarts without week rollover or auto-clearing', (t) => {
  const f = fixture(t);
  const added = f.store.apply(OWNER_A, add('  检查部署脚本  ', 'add-deploy'), []);
  assert.equal(added.revision, 1);
  assert.equal(added.items.length, 1);
  const item = added.items[0];
  assert.equal(item.text, '检查部署脚本');
  assert.equal(item.checked, false);
  assert.equal(item.createdAt, T0);
  assert.equal(item.updatedAt, T0);
  assert.equal(item.checkedAt, null);
  assert.ok(!('week' in added) && !('period' in added));

  f.advance(60_000);
  const checked = f.store.apply(OWNER_A, setChecked(item.id, true, 'check-deploy'), []);
  assert.equal(checked.revision, 2);
  assert.equal(checked.items[0].checked, true);
  assert.equal(checked.items[0].checkedAt, T0 + 60_000);
  assert.equal(checked.items[0].updatedAt, T0 + 60_000);

  f.advance(60_000);
  const second = f.store.apply(OWNER_A, add('清理临时分支', 'add-branch'), []);
  assert.equal(second.items.length, 2);
  const branch = second.items[1];

  f.advance(60_000);
  const unchecked = f.store.apply(OWNER_A, setChecked(item.id, false, 'uncheck-deploy'), []);
  assert.equal(unchecked.items[0].checked, false);
  assert.equal(unchecked.items[0].checkedAt, null);
  assert.equal(unchecked.items[0].updatedAt, T0 + 180_000);

  f.advance(60_000);
  const removed = f.store.apply(OWNER_A, removeItem(branch.id, 'remove-branch'), []);
  assert.equal(removed.items.length, 1);

  // Weeks pass; nothing is cleared, archived or relabelled.
  f.advance(21 * 86_400_000);
  const reopened = f.reopen();
  const later = reopened.view(OWNER_A, []);
  assert.deepEqual(later.items, removed.items);
  assert.equal(later.revision, removed.revision);
  assert.deepEqual(reopened.scope(OWNER_A), { projects: [], excluded: [] });

  const rechecked = reopened.apply(OWNER_A, setChecked(item.id, true, 'recheck-deploy'), []);
  assert.equal(rechecked.items[0].checkedAt, T0 + 21 * 86_400_000 + 240_000);
  const after = f.reopen().view(OWNER_A, []);
  assert.equal(after.items[0].checked, true);
  assert.equal(after.items[0].checkedAt, rechecked.items[0].checkedAt);
});

test('binds only visible sources and never resurrects revoked bindings', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.store.scope(OWNER_A), { projects: [], excluded: [] });
  // No implicit authorization from defaults: nothing is visible until explicitly scoped.
  expectCode(() => f.store.apply(OWNER_A, bind(SESSION_1), []), 'forbidden');
  expectCode(() => f.store.apply(OWNER_A, bind(SESSION_1), [SESSION_2]), 'forbidden');

  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_A, true), { projects: [WORKSPACE_A], excluded: [] });
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_A, true), { projects: [WORKSPACE_A], excluded: [] });
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_B, true), {
    projects: [WORKSPACE_A, WORKSPACE_B],
    excluded: [],
  });
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_A, false), { projects: [WORKSPACE_B], excluded: [] });
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_A, false), { projects: [WORKSPACE_B], excluded: [] });

  const bound = f.store.apply(OWNER_A, bind(SESSION_1, 'bind-1'), [SESSION_1, SESSION_2]);
  assert.equal(bound.bindings.length, 1);
  assert.deepEqual(Object.keys(bound.bindings[0]).sort(), ['createdAt', 'id', 'sourceId']);
  assert.equal(bound.bindings[0].sourceId, SESSION_1);
  assert.equal(bound.bindings[0].createdAt, T0);

  // Duplicate bind fails closed.
  expectCode(() => f.store.apply(OWNER_A, bind(SESSION_1), [SESSION_1, SESSION_2]), 'duplicate');

  // Excluding prunes the binding immediately and persists.
  assert.deepEqual(f.store.exclude(OWNER_A, SESSION_1, true).excluded, [SESSION_1]);
  assert.equal(f.store.view(OWNER_A, [SESSION_1, SESSION_2]).bindings.length, 0);
  assert.equal(f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).bindings.length, 0);
  expectCode(() => f.store.apply(OWNER_A, bind(SESSION_1), [SESSION_1, SESSION_2]), 'forbidden');

  // Exclusion is idempotent and cannot be cleared by passing the session as visible.
  const excludedRevision = f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).revision;
  assert.deepEqual(f.store.exclude(OWNER_A, SESSION_1, true).excluded, [SESSION_1]);
  assert.equal(f.store.view(OWNER_A, [SESSION_1, SESSION_2]).revision, excludedRevision);
  assert.equal(f.store.view(OWNER_A, [SESSION_1]).bindings.length, 0);

  // Re-including does not resurrect the old binding.
  assert.deepEqual(f.store.exclude(OWNER_A, SESSION_1, false).excluded, []);
  assert.equal(f.store.exclude(OWNER_A, SESSION_1, false).excluded.length, 0);
  assert.equal(f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).bindings.length, 0);

  // Explicit rebind is a new user action and is allowed.
  const rebound = f.store.apply(OWNER_A, bind(SESSION_1, 'bind-2'), [SESSION_1, SESSION_2]);
  assert.equal(rebound.bindings.length, 1);
  assert.notEqual(rebound.bindings[0].id, bound.bindings[0].id);

  // Visibility-set revocation prunes and persists too.
  const both = f.store.apply(OWNER_A, bind(SESSION_2, 'bind-3'), [SESSION_1, SESSION_2]);
  assert.equal(both.bindings.length, 2);
  const pruned = f.store.view(OWNER_A, [SESSION_1]);
  assert.deepEqual(pruned.bindings.map((entry) => entry.sourceId), [SESSION_1]);
  assert.deepEqual(
    f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).bindings.map((entry) => entry.sourceId),
    [SESSION_1],
  );

  // apply() prunes revoked bindings before running its op, even when the op then fails.
  f.store.apply(OWNER_A, bind(SESSION_2, 'bind-again'), [SESSION_1, SESSION_2]);
  expectCode(() => f.store.apply(OWNER_A, setChecked('missing-item', false, 'prune-then-fail'), [SESSION_1]), 'not-found');
  assert.deepEqual(
    f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).bindings.map((entry) => entry.sourceId),
    [SESSION_1],
  );

  // Revoking the project permission and passing the new empty visibility set prunes the rest.
  assert.deepEqual(f.store.project(OWNER_A, WORKSPACE_B, false), { projects: [], excluded: [] });
  assert.equal(f.store.view(OWNER_A, []).bindings.length, 0);
  assert.equal(f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]).bindings.length, 0);
});

test('rejects malformed input without side effects', (t) => {
  const f = fixture(t);
  expectCode(() => f.store.scope(''), 'invalid-input');
  expectCode(() => f.store.scope('with space'), 'invalid-input');
  expectCode(() => f.store.scope('bad\u0000owner'), 'invalid-input');
  expectCode(() => f.store.scope(42 as unknown as string), 'invalid-input');

  for (const bad of ['relative/path', '/a/../b', '/a/b/', '/', '', '/a\u0000b', '/a\nb', '/' + 'x'.repeat(1100)]) {
    expectCode(() => f.store.project(OWNER_A, bad, true), 'invalid-input');
  }
  expectCode(() => f.store.project(OWNER_A, WORKSPACE_A, 'yes' as unknown as boolean), 'invalid-input');

  for (const bad of ['', 'a b', 'x'.repeat(300), 'a\nb', 7 as unknown as string]) {
    expectCode(() => f.store.exclude(OWNER_A, bad, true), 'invalid-input');
  }
  expectCode(() => f.store.exclude(OWNER_A, SESSION_1, 1 as unknown as boolean), 'invalid-input');

  expectCode(() => f.store.view(OWNER_A, 'not-an-array' as unknown as string[]), 'invalid-input');
  expectCode(() => f.store.view(OWNER_A, [123 as unknown as string]), 'invalid-input');
  expectCode(() => f.store.view(OWNER_A, [SESSION_1, 'bad id']), 'invalid-input');
  expectCode(
    () => f.store.view(OWNER_A, new Array<string>(LOCAL_REVIEW_LIMITS.maxVisibleSources + 1).fill(SESSION_1)),
    'invalid-input',
  );

  const invalidOps: unknown[] = [
    null,
    [],
    'item.add',
    { type: 'item.add', text: 'x' },
    { opId: 'bad op', type: 'item.add', text: 'x' },
    { opId: 'op-x', type: 'item.add', text: '   ' },
    { opId: 'op-x', type: 'item.add', text: 'line\nbreak' },
    { opId: 'op-x', type: 'item.add', text: 'x'.repeat(LOCAL_REVIEW_LIMITS.maxTextLength + 1) },
    { opId: 'op-x', type: 'item.add', text: 'ok', extra: true },
    { opId: 'op-x', type: 'item.setChecked', itemId: 'i', checked: 'yes' },
    { opId: 'op-x', type: 'item.setChecked', itemId: '', checked: true },
    { opId: 'op-x', type: 'item.remove', itemId: 42 },
    { opId: 'op-x', type: 'source.bind', sourceId: '' },
    { opId: 'op-x', type: 'source.unbind', bindingId: '' },
    { opId: 'op-x', type: 'unknown.op' },
  ];
  for (const bad of invalidOps)
    expectCode(() => f.store.apply(OWNER_A, bad as LocalReviewOp, [SESSION_1]), 'invalid-input');

  // Nothing was created by any rejected call.
  assert.equal(existsSync(f.ownersDir), false);
  assert.deepEqual(f.store.scope(OWNER_A), { projects: [], excluded: [] });
});

test('enforces capacity limits fail-closed', (t) => {
  const f = fixture(t);
  for (let i = 0; i < LOCAL_REVIEW_LIMITS.maxItems; i++)
    f.store.apply(OWNER_A, add(`检查项 ${i}`, `cap-item-${i}`), []);
  assert.equal(f.store.view(OWNER_A, []).items.length, LOCAL_REVIEW_LIMITS.maxItems);
  expectCode(() => f.store.apply(OWNER_A, add('溢出项', 'cap-item-over'), []), 'capacity');
  assert.equal(f.reopen().view(OWNER_A, []).items.length, LOCAL_REVIEW_LIMITS.maxItems);

  for (let i = 0; i < LOCAL_REVIEW_LIMITS.maxProjects; i++)
    f.store.project(OWNER_A, `/Users/test/project-${i}`, true);
  expectCode(() => f.store.project(OWNER_A, '/Users/test/project-over', true), 'capacity');
  assert.equal(f.store.scope(OWNER_A).projects.length, LOCAL_REVIEW_LIMITS.maxProjects);

  for (let i = 0; i < LOCAL_REVIEW_LIMITS.maxExcluded; i++)
    f.store.exclude(OWNER_A, `excluded-${i}`, true);
  expectCode(() => f.store.exclude(OWNER_A, 'excluded-over', true), 'capacity');
  assert.equal(f.store.scope(OWNER_A).excluded.length, LOCAL_REVIEW_LIMITS.maxExcluded);

  const visible = Array.from({ length: LOCAL_REVIEW_LIMITS.maxBindings + 1 }, (_, i) => `source-${i}`);
  for (let i = 0; i < LOCAL_REVIEW_LIMITS.maxBindings; i++)
    f.store.apply(OWNER_A, bind(visible[i], `cap-bind-${i}`), visible);
  expectCode(
    () => f.store.apply(OWNER_A, bind(visible[LOCAL_REVIEW_LIMITS.maxBindings], 'cap-bind-over'), visible),
    'capacity',
  );
  assert.equal(f.reopen().view(OWNER_A, visible).bindings.length, LOCAL_REVIEW_LIMITS.maxBindings);
});

test('fails closed on corrupt storage without overwriting or clearing exclusions', (t) => {
  const f = fixture(t);
  const seeded = seedOwner(f, OWNER_A);
  const file = f.fileFor(OWNER_A);
  const valid = readFileSync(file, 'utf8');
  const validRecord = JSON.parse(valid) as Record<string, any>;
  assert.equal(validRecord.owner, OWNER_A);
  assert.deepEqual(validRecord.scope, { projects: [WORKSPACE_A], excluded: [SESSION_3] });

  const assertLocked = (expectedCode: LocalReviewErrorCode = 'corrupt') => {
    const before = readFileSync(file);
    expectCode(() => f.reopen().scope(OWNER_A), expectedCode);
    expectCode(() => f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]), expectedCode);
    expectCode(() => f.reopen().apply(OWNER_A, add('不应保存', 'corrupt-add'), [SESSION_1, SESSION_2]), expectedCode);
    expectCode(
      () => f.reopen().apply(OWNER_A, setChecked(seeded.itemId, true, 'corrupt-check'), [SESSION_1, SESSION_2]),
      expectedCode,
    );
    expectCode(() => f.reopen().project(OWNER_A, WORKSPACE_B, true), expectedCode);
    expectCode(() => f.reopen().exclude(OWNER_A, SESSION_3, false), expectedCode);
    expectCode(() => f.reopen().exclude(OWNER_A, SESSION_1, true), expectedCode);
    assert.deepEqual(readFileSync(file), before);
  };

  writeRaw(file, '{broken');
  assertLocked();

  writeRaw(file, Buffer.from([0xff, 0xfe, 0x00, 0x7b]));
  assertLocked();

  writeRaw(file, '');
  assertLocked();

  writeRaw(file, 'x'.repeat(LOCAL_REVIEW_LIMITS.maxFileBytes + 1));
  assertLocked();

  const mutations: Array<(record: Record<string, any>) => void> = [
    (record) => {
      record.version = 2;
    },
    (record) => {
      delete record.scope;
    },
    (record) => {
      record.scope.excluded = 'not-an-array';
    },
    (record) => {
      record.scope.projects = ['relative/path'];
    },
    (record) => {
      record.scope.excluded = [SESSION_3, SESSION_3];
    },
    (record) => {
      record.items.push({ ...record.items[0] });
    },
    (record) => {
      record.items[0].text = 'line\nbreak';
    },
    (record) => {
      record.items[0].checked = true;
      record.items[0].checkedAt = null;
    },
    (record) => {
      record.items[0].checked = false;
      record.items[0].checkedAt = 123;
    },
    (record) => {
      record.bindings[0].sourceId = SESSION_3;
    },
    (record) => {
      record.bindings.push({ ...record.bindings[0], sourceId: SESSION_2 });
    },
    (record) => {
      record.bindings.push({ ...record.bindings[0], id: 'other-binding' });
    },
    (record) => {
      record.bindings[0].title = 'foreign title';
    },
    (record) => {
      record.applied[0].digest = 'not-a-digest';
    },
    (record) => {
      record.extra = true;
    },
  ];
  for (const mutate of mutations) {
    const record = structuredClone(validRecord);
    mutate(record);
    writeRaw(file, JSON.stringify(record));
    assertLocked();
  }

  // Restoring the original bytes restores access; nothing was silently repaired or cleared.
  writeRaw(file, valid);
  const restored = f.reopen().view(OWNER_A, [SESSION_1, SESSION_2]);
  assert.equal(restored.items.length, 1);
  assert.equal(restored.bindings.length, 1);
  assert.deepEqual(restored.scope, { projects: [WORKSPACE_A], excluded: [SESSION_3] });
});

test('rejects symlinked or non-regular store files and isolates corrupted owners', (t) => {
  const f = fixture(t);
  seedOwner(f, OWNER_A);
  f.store.apply(OWNER_B, add('B 的检查项', 'b-add'), []);
  const fileA = f.fileFor(OWNER_A);
  const decoy = join(f.root, 'decoy.json');
  writeRaw(
    decoy,
    JSON.stringify({
      version: 1,
      owner: OWNER_A,
      revision: 0,
      scope: { projects: [], excluded: [] },
      items: [],
      bindings: [],
      applied: [],
    }),
  );
  const decoyBefore = readFileSync(decoy);
  unlinkSync(fileA);
  symlinkSync(decoy, fileA);
  expectCode(() => f.reopen().view(OWNER_A, [SESSION_1]), 'corrupt');
  expectCode(() => f.reopen().apply(OWNER_A, add('不应写入', 'symlink-add'), [SESSION_1]), 'corrupt');
  assert.deepEqual(readFileSync(decoy), decoyBefore);

  // A corrupted owner never affects another owner.
  writeRaw(decoy, '{broken');
  expectCode(() => f.reopen().view(OWNER_A, [SESSION_1]), 'corrupt');
  const viewB = f.reopen().view(OWNER_B, []);
  assert.equal(viewB.items.length, 1);
  assert.equal(viewB.items[0].text, 'B 的检查项');
  assert.deepEqual(f.reopen().scope(OWNER_B), { projects: [], excluded: [] });

  // A directory planted at the owner file path is rejected too.
  unlinkSync(fileA);
  mkdirSync(fileA);
  expectCode(() => f.reopen().view(OWNER_A, []), 'corrupt');
  expectCode(() => f.reopen().apply(OWNER_A, add('不应写入', 'dir-add'), []), 'corrupt');
});

test('reports read and write failures without pretending to save', (t) => {
  const f = fixture(t);
  const added = f.store.apply(OWNER_A, add('原始检查项', 'rw-add'), []);
  const itemId = added.items[0].id;
  const file = f.fileFor(OWNER_A);
  const before = readFileSync(file);

  if (process.getuid?.() === 0) {
    t.skip('root bypasses file permission checks');
    return;
  }

  // Read failure: the error is surfaced and the file is left untouched.
  chmodSync(file, 0o000);
  try {
    expectCode(() => f.reopen().view(OWNER_A, []), 'read');
    expectCode(() => f.reopen().apply(OWNER_A, add('不应覆盖', 'read-fail-add'), []), 'read');
    expectCode(() => f.reopen().scope(OWNER_A), 'read');
    expectCode(() => f.reopen().project(OWNER_A, WORKSPACE_A, true), 'read');
  } finally {
    chmodSync(file, 0o600);
  }
  assert.deepEqual(readFileSync(file), before);
  assert.equal(f.reopen().view(OWNER_A, []).items.length, 1);

  // Write failure: the op is reported as failed and nothing is saved or cached.
  chmodSync(f.ownersDir, 0o500);
  try {
    expectCode(() => f.reopen().apply(OWNER_A, add('写入失败项', 'write-fail-add'), []), 'write');
    expectCode(() => f.reopen().apply(OWNER_A, setChecked(itemId, true, 'write-fail-check'), []), 'write');
    expectCode(() => f.reopen().project(OWNER_A, WORKSPACE_A, true), 'write');
    expectCode(() => f.reopen().exclude(OWNER_A, SESSION_1, true), 'write');
  } finally {
    chmodSync(f.ownersDir, 0o700);
  }
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(f.reopen().view(OWNER_A, []), added);
  assert.deepEqual(readdirSync(f.ownersDir), [hashName(OWNER_A)]);

  // The failed op was not recorded, so retrying the same opId now succeeds exactly once.
  const retried = f.reopen().apply(OWNER_A, add('写入失败项', 'write-fail-add'), []);
  assert.equal(retried.items.length, 2);
  assert.equal(f.reopen().view(OWNER_A, []).items.length, 2);
});

test('makes retries idempotent and rejects conflicting or duplicate operations', (t) => {
  const f = fixture(t);
  const first = f.store.apply(OWNER_A, add('检查发布清单', 'retry-add'), []);
  assert.equal(first.items.length, 1);
  const itemId = first.items[0].id;

  // Exact retry returns the same state without duplicating.
  const replay = f.reopen().apply(OWNER_A, add('  检查发布清单  ', 'retry-add'), []);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(replay.items, first.items);
  assert.equal(f.reopen().view(OWNER_A, []).items.length, 1);

  // Same opId with a different payload is a conflict.
  expectCode(() => f.store.apply(OWNER_A, add('不同内容', 'retry-add'), []), 'conflict');
  expectCode(() => f.store.apply(OWNER_A, removeItem(itemId, 'retry-add'), []), 'conflict');
  assert.equal(f.reopen().view(OWNER_A, []).items.length, 1);

  // Duplicate item text with a fresh opId fails closed.
  expectCode(() => f.store.apply(OWNER_A, add('检查发布清单', 'dup-text'), []), 'duplicate');

  // A stale replay must not flip state back after a newer operation.
  const checked = f.store.apply(OWNER_A, setChecked(itemId, true, 'retry-check'), []);
  assert.equal(checked.items[0].checked, true);
  const unchecked = f.store.apply(OWNER_A, setChecked(itemId, false, 'retry-uncheck'), []);
  assert.equal(unchecked.items[0].checked, false);
  const staleReplay = f.reopen().apply(OWNER_A, setChecked(itemId, true, 'retry-check'), []);
  assert.equal(staleReplay.items[0].checked, false);
  assert.equal(staleReplay.revision, unchecked.revision);

  // Setting the same value again is an accepted no-op that does not bump revision.
  const sameValue = f.store.apply(OWNER_A, setChecked(itemId, false, 'retry-same'), []);
  assert.equal(sameValue.revision, unchecked.revision);

  // Bind/unbind retry semantics.
  const bound = f.store.apply(OWNER_A, bind(SESSION_1, 'retry-bind'), [SESSION_1]);
  const bindingId = bound.bindings[0].id;
  const bindReplay = f.reopen().apply(OWNER_A, bind(SESSION_1, 'retry-bind'), [SESSION_1]);
  assert.deepEqual(bindReplay.bindings, bound.bindings);
  expectCode(() => f.store.apply(OWNER_A, bind(SESSION_1, 'dup-bind'), [SESSION_1]), 'duplicate');
  const unbound = f.store.apply(OWNER_A, unbind(bindingId, 'retry-unbind'), [SESSION_1]);
  assert.equal(unbound.bindings.length, 0);
  const unbindReplay = f.reopen().apply(OWNER_A, unbind(bindingId, 'retry-unbind'), [SESSION_1]);
  assert.equal(unbindReplay.bindings.length, 0);
  expectCode(() => f.store.apply(OWNER_A, unbind(bindingId, 'dup-unbind'), [SESSION_1]), 'not-found');

  // Remove retry semantics, and an old add replay never resurrects the item.
  const removed = f.store.apply(OWNER_A, removeItem(itemId, 'retry-remove'), []);
  assert.equal(removed.items.length, 0);
  const removeReplay = f.reopen().apply(OWNER_A, removeItem(itemId, 'retry-remove'), []);
  assert.equal(removeReplay.items.length, 0);
  const addReplay = f.reopen().apply(OWNER_A, add('检查发布清单', 'retry-add'), []);
  assert.equal(addReplay.items.length, 0);
  expectCode(() => f.store.apply(OWNER_A, removeItem(itemId, 'dup-remove'), []), 'not-found');
  expectCode(() => f.store.apply(OWNER_A, setChecked(itemId, true, 'missing-check'), []), 'not-found');
  assert.equal(f.reopen().view(OWNER_A, []).items.length, 0);
});

test('writes atomically with 0600 files, 0700 directories and defensive copies', (t) => {
  const f = fixture(t);
  f.store.project(OWNER_A, WORKSPACE_A, true);
  f.store.apply(OWNER_A, add('检查权限', 'perm-add'), []);
  f.store.apply(OWNER_A, bind(SESSION_1, 'perm-bind'), [SESSION_1]);

  assert.equal(statSync(join(f.root, 'local-review')).mode & 0o777, 0o700);
  assert.equal(statSync(f.ownersDir).mode & 0o777, 0o700);
  const file = f.fileFor(OWNER_A);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(readdirSync(f.ownersDir).every((name) => name.endsWith('.json')));

  // Returned views and scopes are defensive copies.
  const view = f.store.view(OWNER_A, [SESSION_1]);
  view.items[0].text = 'tampered';
  view.bindings.length = 0;
  view.scope.projects.push('/tmp/injected');
  const again = f.store.view(OWNER_A, [SESSION_1]);
  assert.equal(again.items[0].text, '检查权限');
  assert.equal(again.bindings.length, 1);
  assert.deepEqual(again.scope.projects, [WORKSPACE_A]);

  const scope = f.store.scope(OWNER_A);
  scope.excluded.push(SESSION_2);
  scope.projects.length = 0;
  assert.deepEqual(f.store.scope(OWNER_A), { projects: [WORKSPACE_A], excluded: [] });

  // Looser existing permissions are tightened on read without touching content.
  chmodSync(file, 0o644);
  const content = readFileSync(file);
  f.reopen().view(OWNER_A, [SESSION_1]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file), content);

  // Reading an untouched owner creates nothing on disk.
  const untouched = fixture(t);
  assert.deepEqual(untouched.store.view('never-written', []), {
    scope: { projects: [], excluded: [] },
    items: [],
    bindings: [],
    revision: 0,
  });
  assert.equal(existsSync(join(untouched.root, 'local-review')), false);
});
