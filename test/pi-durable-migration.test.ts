import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { migrateExecution } from '../src/pi/durable-storage';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiCatalog } from '../src/pi/catalog';
import { databaseFile } from '../src/pi/profile-location';

function oldProfile(t: TestContext, future = false) {
  const root = mkdtempSync(join(tmpdir(), 'friend-legacy-profile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sid = randomUUID(),
    file = databaseFile(root),
    path = join(root, 'pi-sessions', sid);
  mkdirSync(path, { recursive: true });
  const transcript = join(path, 'old.jsonl');
  writeFileSync(transcript, '{"type":"session","id":"legacy"}\n{"partial":');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE commands(id TEXT PRIMARY KEY, sid TEXT NOT NULL, created INTEGER NOT NULL,
      state TEXT NOT NULL, payload TEXT) STRICT;
    CREATE TABLE unrelated(id TEXT PRIMARY KEY) STRICT;
    INSERT INTO unrelated VALUES('unchanged');
    PRAGMA user_version=23;`);
  db.prepare('INSERT INTO sessions VALUES(?,?)').run(
    sid,
    JSON.stringify({
      id: sid,
      kind: 'chat',
      workspace: root,
      status: 'running',
      temporary: false,
      archived: false,
      created: 1,
      updated: 1,
      draft: '保留旧草稿',
      title: '旧会话',
      agentMode: 'standard',
      file: transcript,
      piSessionId: 'legacy',
      permission: 'ask',
    }),
  );
  for (const id of ['pending', 'same', 'internal', 'discarded']) {
    db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(
      id,
      sid,
      1,
      id === 'discarded' ? 'discarded' : 'queued',
      ['internal', 'discarded'].includes(id)
        ? null
        : JSON.stringify({ id, text: '同文', attachments: [], mode: 'followUp', status: 'queued' }),
    );
  }
  if (future)
    db.exec(`CREATE TABLE pi_execution_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, fingerprint TEXT NOT NULL) STRICT;
    INSERT INTO pi_execution_migrations VALUES(500,1,'newer-client')`);
  const copy = join(root, 'isolated-before.sqlite');
  db.prepare('VACUUM INTO ?').run(copy);
  db.close();
  return { root, file, sid, transcript, copy };
}

test('A07 old profile upgrades twice without inventing an input, a receipt or a draft from damaged JSONL', (t) => {
  const { root, sid, transcript, copy } = oldProfile(t);
  const body = readFileSync(transcript);
  for (let pass = 0; pass < 2; pass++) {
    const catalog = new PiCatalog(root);
    try {
      assert.equal(catalog.get(sid).draft, '保留旧草稿');
      assert.equal(catalog.get(sid).status, 'interrupted');
      assert.deepEqual(
        catalog.queue(sid).map((c) => [c.id, c.text, c.status]),
        [
          ['pending', '同文', 'uncertain'],
          ['same', '同文', 'uncertain'],
        ],
      );
      assert.equal(catalog.db.prepare('SELECT count(*) n FROM pi_input_receipts').get()!.n, 0);
      assert.equal(
        catalog.db.prepare("SELECT state FROM commands WHERE id='discarded'").get()!.state,
        'discarded',
      );
      assert.deepEqual(readFileSync(transcript), body);
      assert.equal(catalog.db.prepare('SELECT * FROM unrelated').get()!.id, 'unchanged');
      assert.equal(catalog.db.prepare('PRAGMA user_version').get()!.user_version, 23);
      assert.equal(
        catalog.db.prepare('SELECT count(*) n FROM pi_execution_migrations WHERE version=1').get()!.n,
        1,
      );
    } finally {
      catalog.close();
    }
  }
  const before = new DatabaseSync(copy, { readOnly: true });
  try {
    assert.equal(before.prepare("SELECT count(*) n FROM commands WHERE state='queued'").get()!.n, 3);
  } finally {
    before.close();
  }
});

test('A07 a newer execution schema prevents any startup changes or dispatch in an older application', (t) => {
  const { root, file } = oldProfile(t, true);
  let opened: PiCatalog | undefined;
  try {
    assert.throws(
      () => {
        opened = new PiCatalog(root);
      },
      { code: 'FRIEND_UPGRADE_BLOCKED' },
    );
  } finally {
    opened?.close();
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(JSON.parse(String(db.prepare('SELECT data FROM sessions').get()!.data)).status, 'running');
    assert.equal(db.prepare("SELECT count(*) n FROM commands WHERE state='queued'").get()!.n, 3);
    assert.equal(db.prepare('SELECT version FROM pi_execution_migrations').get()!.version, 500);
  } finally {
    db.close();
  }
});

test('A07 a killed migration rolls back DDL and legacy writes, two fresh starts read the same data', (t) => {
  const { root, file, transcript } = oldProfile(t);
  const body = readFileSync(transcript);
  const worker = String.raw`
    import { DatabaseSync } from 'node:sqlite';
    import { migrateExecution } from './src/pi/durable-storage.ts';
    const db=new DatabaseSync(process.argv[1]);
    migrateExecution(db, ()=>{},[{version:1,tables:['pi_probe'],install(db) {
      db.exec("CREATE TABLE pi_probe(id TEXT);DELETE FROM commands;DELETE FROM sessions;");
      process.kill(process.pid,'SIGKILL');
    }}]);
  `;
  const cut = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker, file], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.equal(cut.signal, 'SIGKILL', cut.stderr);
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('pi_probe','pi_execution_migrations')")
        .get()!.n,
      0,
    );
    assert.equal(db.prepare('SELECT count(*) n FROM commands').get()!.n, 4);
  } finally {
    db.close();
  }
  for (let n = 0; n < 2; n++) {
    const fresh = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        String.raw`
      import {PiCatalog} from './src/pi/catalog.ts';
      const c=new PiCatalog(process.argv[1]);
      const s=c.list()[0];
      console.log(JSON.stringify([s.draft,c.queue(s.id).map(x=>x.status)]));
      c.close();
    `,
        root,
      ],
      { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 20000, encoding: 'utf8' },
    );
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.deepEqual(JSON.parse(fresh.stdout), ['保留旧草稿', ['uncertain', 'uncertain']]);
  }
  assert.deepEqual(readFileSync(transcript), body);
});

test('A07 failed upgrade remains query-only and a lost step table cannot be recreated as empty', (t) => {
  const { root, file } = oldProfile(t);
  const db = new DatabaseSync(file);
  try {
    assert.throws(
      () =>
        migrateExecution(db, () => {}, [
          {
            version: 1,
            tables: ['pi_probe'],
            install(db) {
              db.exec('CREATE TABLE pi_probe(id TEXT); DELETE FROM commands');
              throw Error('injected');
            },
          },
        ]),
      { code: 'FRIEND_UPGRADE_BLOCKED' },
    );
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare('PRAGMA query_only').get()!.query_only, 1);
    assert.throws(() => db.exec('DELETE FROM commands'), /readonly|read.only/i);
    assert.equal(db.prepare('SELECT count(*) n FROM commands').get()!.n, 4);
  } finally {
    db.close();
  }
  const old = new PiCatalog(root);
  old.db.exec('DROP TABLE pi_execution_lifecycle');
  old.close();
  assert.throws(() => new PiCatalog(root), { code: 'FRIEND_UPGRADE_BLOCKED' });
});

test('A07 a missing retention trigger stops startup before changing any queued command', (t) => {
  const { root, file } = oldProfile(t);
  const owner = new PiCatalog(root);
  owner.db.exec("DROP TRIGGER pi_material_finish; UPDATE commands SET state='queued' WHERE id='same'");
  owner.close();
  let unexpected: PiCatalog | undefined;
  try {
    assert.throws(
      () => {
        unexpected = new PiCatalog(root);
      },
      { code: 'FRIEND_UPGRADE_BLOCKED' },
    );
  } finally {
    unexpected?.close();
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT state FROM commands WHERE id='same'").get()!.state, 'queued');
  } finally {
    db.close();
  }
});

test('A07 a session update keeps its receipts even with recursive triggers, actual deletion removes them', (t) => {
  const { root, sid } = oldProfile(t);
  const owner = new PiCatalog(root);
  try {
    owner.db.exec('PRAGMA recursive_triggers=ON');
    owner.db.prepare("INSERT INTO pi_draft_restores VALUES(?, 'op', 'request', 1, 2)").run(sid);
    const count = () => owner.db.prepare('SELECT count(*) n FROM pi_draft_restores WHERE sid=?').get(sid)!.n;
    owner.save({ ...owner.get(sid), pinned: true });
    assert.equal(count(), 1);
    owner.db.prepare('DELETE FROM sessions WHERE id=?').run(sid);
    assert.equal(count(), 0);
  } finally {
    owner.close();
  }
});
