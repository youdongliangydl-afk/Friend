import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DraftAttachmentStore } from '../src/pi/draft-attachments';
import { editedMaterials, installDurableMaterials } from '../src/pi/durable-materials';
import { PiHost } from '../src/pi/host';
import type { Message, MessageQuote, QueueItem } from '../src/pi/shared';
import type { ToWorker } from '../src/pi/wire';

type Input = Extract<ToWorker, { type: 'send' }>;
type Draft = { attachments: string[]; replyTo?: MessageQuote; missing: number };
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
const message = '保留输入的文字';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-materials-')));
  const workspace = join(base, '工作区');
  mkdirSync(workspace);
  const source = join(workspace, 'sample.txt');
  writeFileSync(source, 'ORIGINAL');
  const posts: Input[] = [];
  const runner = {
    ready: true,
    revision: 0,
    pending: new Map(),
    callbacks: new Map(),
    remotes: new Map(),
    questionTimers: new Map(),
    child: {
      connected: true,
      send(cmd: Input) {
        posts.push(cmd);
      },
    },
    outgoing: [] as Input[],
  };
  function start() {
    const host = new PiHost(
      join(base, 'profile'),
      '',
      {
        get: () => ({
          profiles: [{ id: 'local', active: true, locked: false, model: 'local', baseUrl: '' }],
          defaultMode: 'followUp',
          permission: 'ask',
          webProvider: 'duckduckgo',
          webConfigured: false,
        }),
        model: () => {
          throw Error('Unexpected model request');
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    // Keep real admission, transaction, pre-ready buffer and send checks. Capture only the IPC boundary.
    Reflect.set(host, 'open', () => runner);
    return host;
  }
  let host = start();
  const session = () => host.catalog.create(host.config.get(), { workspace });
  const id = session().id;
  const file = join(host.catalog.dir(id), 'fixture_branch.jsonl');
  const header = JSON.stringify({ type: 'session', id: 'branch', cwd: workspace });
  mkdirSync(host.catalog.dir(id), { recursive: true });
  writeFileSync(file, header + '\n');
  const current = () => host.catalog.get(id);
  Object.assign(current(), { file, piSessionId: 'branch' });
  host.catalog.save(current());
  const count = () => host.catalog.db.prepare('SELECT count(*) AS n FROM pi_durable_materials').get()!.n;
  function send(attachments: string[] = ['sample.txt'], replyTo?: MessageQuote, target = id) {
    const requestId = randomUUID();
    host.send({ id: target, type: 'send', requestId, mode: 'followUp', text: message, attachments, replyTo });
    return host.catalog.queueItem(requestId, target)!;
  }
  function recover(item: QueueItem) {
    return host.recoverDraftMaterials(current(), item, item.id);
  }
  // A03 owns the UI/operation ID. Reproduce its transfer order in the same SQLite transaction.
  function transfer(item: QueueItem) {
    const draft = recover(item);
    host.catalog.atomic(() => {
      host.catalog.save(
        Object.assign(current(), { draft: item.text, draftRestore: { ...draft, requestId: item.id } }),
      );
      assert.ok(host.catalog.mark(item.id, id, 'discarded'));
    });
    return draft;
  }
  const restored = () =>
    host.recoverDraftMaterials(current(), Reflect.get(current(), 'draftRestore') as Draft);
  const registry = () =>
    new DraftAttachmentStore(join(base, 'drafts.json'), (sid, issue) =>
      host.draftMaterials.scope(host.catalog.get(sid), issue),
    );
  async function restart() {
    await host.close();
    host = start();
  }
  t.after(async () => {
    await host.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    workspace,
    id,
    file,
    source,
    posts,
    runner,
    session,
    current,
    send,
    count,
    recover,
    transfer,
    restored,
    registry,
    restart,
    get host() {
      return host;
    },
  };
}

test('A04 | restoring after two restarts reads the original text, image and directory listing only', async (t) => {
  const f = fixture(t);
  const image = join(f.workspace, 'sample.png');
  writeFileSync(image, Buffer.from(png, 'base64'));
  const folder = join(f.workspace, 'folder');
  mkdirSync(folder);
  writeFileSync(join(folder, 'name.txt'), 'NEVER_READ_DIRECTORY_BODIES');
  const sent = f.send(['sample.txt', image, folder, 'sample.txt']);
  assert.equal(sent.attachments.length, 3);
  assert.ok(sent.attachments.every((ref) => ref.startsWith('friend-attachment:')));
  assert.doesNotMatch(JSON.stringify(sent), /ORIGINAL|iVBORw/);
  assert.ok(!JSON.stringify(sent).includes(f.workspace));
  assert.equal(f.count(), 3);
  // The queue alone has no draft re-send rights.
  assert.throws(() => f.send(sent.attachments), /失效/);
  await f.restart();
  const item = f.host.catalog.queueItem(sent.id, f.id)!;
  assert.equal(item.status, 'uncertain');
  writeFileSync(f.source + '.new', 'REPLACED');
  renameSync(f.source + '.new', f.source);
  rmSync(image);
  rmSync(folder, { recursive: true });
  const draft = f.transfer(item);
  assert.equal(draft.missing, 0);
  assert.deepEqual(draft.attachments, item.attachments);
  await f.restart();
  assert.equal(f.posts.length, 1, 'reading and restarting must never post');
  assert.deepEqual(f.restored(), draft);
  f.send(f.restored().attachments);
  assert.equal(f.posts.length, 2);
  assert.match(f.posts[1].text, /ORIGINAL/);
  assert.match(f.posts[1].text, /name.txt/);
  assert.doesNotMatch(f.posts[1].text, /REPLACED|NEVER_READ_DIRECTORY_BODIES|friend-attachment:/);
  assert.equal(f.posts[1].images?.[0]?.data, png);
  assert.equal(readFileSync(f.source, 'utf8'), 'REPLACED');
});

test('A04 | first worker dispatch checks authorization again after the pre-ready buffer', (t) => {
  const f = fixture(t);
  f.runner.ready = false;
  const item = f.send();
  assert.equal(f.posts.length, 0);
  assert.equal(f.runner.outgoing.length, 1);
  f.host.update(f.id, { permission: 'auto' });
  f.host.update(f.id, { permission: 'ask' });
  f.runner.ready = true;
  assert.throws(
    () => Reflect.get(f.host, 'post').call(f.host, f.current(), f.runner, f.runner.outgoing[0]),
    /失效/,
  );
  assert.equal(f.posts.length, 0);
  assert.equal(f.count(), 0);
  assert.equal(f.recover(item).missing, 1);
});

test('A04 | assignment scope and original branch must still match, including a fork with the same project', (t) => {
  const f = fixture(t);
  appendFileSync(f.file, '{"type":"custom","id":"original","parentId":null}\n');
  let authority = 'grant-a';
  f.host.draftMaterials.authority = () => authority;
  const sent = f.send();
  const other = f.session();
  f.host.draftMaterials.scope(other, true);
  const draft = f.transfer(sent);
  assert.throws(() => f.send(draft.attachments, undefined, other.id), /失效/);
  f.host.draftMaterials.authority = (_, id) => (id === sent.id ? authority : 'different-project');
  assert.throws(() => f.send(draft.attachments), /失效/);
  authority = 'grant-b';
  assert.equal(f.restored().missing, 1);
  authority = 'grant-a';
  appendFileSync(f.file, '{"type":"custom","id":"new-leaf","parentId":null}\n');
  assert.equal(f.restored().missing, 1);
  assert.equal(f.posts.length, 1);
  assert.equal(f.current().draft, message);
});

for (const fault of [
  'missing',
  'tampered',
  'expired',
  'directory',
  'broken-log',
  'archive',
  'reset',
] as const)
  test('A04 | the text survives an invalid material: ' + fault, async (t) => {
    const f = fixture(t);
    const sent = f.send();
    const db = f.host.catalog.db;
    switch (fault) {
      case 'missing':
        db.exec('DELETE FROM pi_durable_materials');
        break;
      case 'tampered':
        db.exec("UPDATE pi_durable_materials SET snapshot=replace(snapshot,'ORIGINAL','REPLACED')");
        break;
      case 'expired':
        db.exec('UPDATE pi_durable_materials SET expires_at=0');
        break;
      case 'directory':
        renameSync(f.workspace, f.workspace + '.old');
        mkdirSync(f.workspace);
        writeFileSync(f.source, 'REPLACED');
        break;
      case 'broken-log':
        appendFileSync(f.file, '{"id":');
        break;
      case 'archive':
        f.current().archived = true;
        f.host.catalog.save(f.current());
        f.current().archived = false;
        f.host.catalog.save(f.current());
        break;
      case 'reset':
        f.host.draftMaterials.revoke(f.id);
        break;
    }
    await f.restart();
    const item = f.host.catalog.queueItem(sent.id, f.id)!;
    const draft = f.transfer(item);
    assert.equal(draft.missing, 1);
    assert.deepEqual(draft.attachments, []);
    assert.equal(f.count(), 0);
    await f.restart();
    assert.equal(f.current().draft, message);
    assert.equal(f.posts.length, 1);
  });

test('A04 | a widget quote is pinned to its resolved source and never exposes HTML through the queue', (t) => {
  const f = fixture(t);
  const source = {
    id: 'card',
    role: 'tool',
    at: 1,
    text: '',
    tool: 'show_widget',
    widget: { title: '同名', html: '<p>original</p>' },
  } as Message;
  Reflect.set(f.host, 'view', () => ({ messages: [source] }));
  const item = f.send([], { id: 'card', role: 'assistant', text: '同名', widget: { selection: 'selected' } });
  assert.ok(item.replyTo?.draftRef);
  assert.equal(item.replyTo.widget?.source, undefined);
  assert.match(f.posts[0].text, /original/);
  assert.ok(!f.posts[0].text.includes(item.replyTo.draftRef));
  const draft = f.transfer(item);
  assert.deepEqual(f.restored(), draft);
  source.widget!.html = '<p>other</p>';
  assert.equal(f.restored().missing, 1);
  assert.throws(() => f.send([], draft.replyTo), /失效/);
  assert.equal(f.posts.length, 1);
});

test('A04 | a failed queue transaction cannot keep a snapshot or dispatch', (t) => {
  const f = fixture(t);
  f.host.catalog.db.exec(
    "CREATE TRIGGER reject_message BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT,'forced'); END",
  );
  assert.throws(() => f.send(), /forced/);
  assert.equal(f.count(), 0);
  assert.equal(f.posts.length, 0);
  assert.deepEqual(f.host.catalog.queue(f.id), []);
});

test('A07 | consumed, discarded, deleted and cleared drafts cannot recover a material handle', async (t) => {
  const f = fixture(t);
  for (const state of ['consumed', 'discarded'] as const) {
    const sent = f.send();
    f.host.catalog.mark(sent.id, f.id, state);
    assert.equal(f.count(), 0);
    assert.throws(() => f.send(sent.attachments));
  }
  const transferred = f.transfer(f.send());
  Reflect.deleteProperty(f.current(), 'draftRestore');
  f.host.catalog.save(f.current());
  assert.equal(f.count(), 0);
  assert.throws(() => f.send(transferred.attachments));
  f.send();
  f.host.catalog.forget(f.id);
  await f.restart();
  assert.equal(f.count(), 0);
  assert.equal(
    f.host.catalog.db.prepare('SELECT 1 FROM pi_material_scopes WHERE sid=?').get(f.id),
    undefined,
  );
});

test('A07 | old paths are never guessed, grants are bound before reading and expire after repeated opens', async (t) => {
  const f = fixture(t);
  const samples = { [f.id]: [f.source] };
  f.registry().remember(f.id, [f.source]);
  await f.restart();
  assert.deepEqual(f.registry().verify(samples), samples);
  assert.deepEqual(f.registry().verify({ [f.session().id]: [f.source] }), {});
  const registry = join(f.base, 'drafts.json');
  const entry = JSON.parse(readFileSync(registry, 'utf8')).entries[0];
  writeFileSync(registry, JSON.stringify({ version: 1, entries: [entry] }));
  assert.deepEqual(f.registry().verify(samples), {});
  f.registry().remember(f.id, [f.source]);
  f.host.draftMaterials.revoke(f.id);
  f.host.draftMaterials.scope(f.current(), true);
  assert.deepEqual(f.registry().verify(samples), {});
  writeFileSync(registry, JSON.stringify({ version: 2, entries: [{ ...entry, expiresAt: 0 }] }));
  assert.deepEqual(f.registry().verify(samples), {});
  const legacy: QueueItem = {
    id: 'legacy',
    text: message,
    mode: 'steer',
    status: 'uncertain',
    attachments: ['sample.txt'],
  };
  assert.equal(f.recover(legacy).missing, 1);
});

test('A07 | the material migration can be rolled back and reapplied without touching old drafts', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE commands(id TEXT PRIMARY KEY,sid TEXT,state TEXT,payload TEXT);
    INSERT INTO sessions VALUES ('old','{"draft":"keep"}');
    BEGIN IMMEDIATE;`);
  installDurableMaterials(db);
  db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_durable_materials'").get(), undefined);
  installDurableMaterials(db);
  installDurableMaterials(db);
  assert.equal(db.prepare('SELECT data FROM sessions').get()?.data, '{"draft":"keep"}');
  assert.equal(db.prepare('SELECT count(*) AS n FROM pi_durable_materials').get()?.n, 0);
});

test('A04 | the first Pi ready binds an existing pending input to exactly one original transcript', async (t) => {
  const f = fixture(t);
  const fresh = f.session();
  f.runner.ready = false;
  const input = f.send(['sample.txt'], undefined, fresh.id);
  const dir = f.host.catalog.dir(fresh.id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'first_first.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'first', cwd: f.workspace }) + '\n');
  Reflect.get(f.host, 'receive').call(f.host, fresh, f.runner, {
    type: 'ready',
    inputReceipts: true,
    effectReceipts: true,
    file,
    piSessionId: 'first',
    tools: [],
    messages: [],
  });
  assert.equal(f.posts.length, 1);
  await f.restart();
  const saved = f.host.catalog.get(fresh.id);
  assert.equal(saved.piSessionId, 'first');
  assert.deepEqual(f.host.recoverDraftMaterials(saved, input, input.id).attachments, input.attachments);
  const other = join(dir, 'other_other.jsonl');
  writeFileSync(other, JSON.stringify({ type: 'session', id: 'other', cwd: f.workspace }) + '\n');
  Object.assign(saved, { piSessionId: 'other', file: other });
  f.host.catalog.save(saved);
  assert.equal(f.count(), 0);
  assert.equal(f.host.recoverDraftMaterials(saved, input, input.id).missing, 1);
});

test('A04 | a replaced native selection cannot be committed and a fresh manual selection can', (t) => {
  const f = fixture(t);
  const picks = f.registry();
  picks.remember(f.id, [f.source]);
  f.host.selectionCurrent = (sid, path) => picks.allows(sid, path);
  writeFileSync(f.source + '.new', 'REPLACED');
  renameSync(f.source + '.new', f.source);
  assert.throws(() => f.send([f.source]), /重新选择/);
  assert.equal(f.posts.length, 0);
  assert.equal(f.count(), 0);
  picks.remember(f.id, [f.source]);
  f.send([f.source]);
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].text, /REPLACED/);
});

test('A07 | orphan and expired rows are pruned without removing an unrelated live input', async (t) => {
  const f = fixture(t);
  const active = f.send();
  const orphan = f.send();
  const expired = f.send();
  assert.equal(f.count(), 3);
  f.host.catalog.db
    .prepare("UPDATE pi_durable_materials SET request_id='missing' WHERE request_id=?")
    .run(orphan.id);
  f.host.catalog.db
    .prepare('UPDATE pi_durable_materials SET expires_at=0 WHERE request_id=?')
    .run(expired.id);
  await f.restart();
  assert.equal(f.count(), 1);
  assert.equal(f.recover(orphan).missing, 1);
  assert.equal(f.recover(expired).missing, 1);
  assert.equal(f.recover(active).missing, 0);
});

test('A04 | a project decision preserves the sender selection without exposing archived matter copies', (t) => {
  const f = fixture(t);
  const secret = join(f.workspace, 'filed.txt');
  writeFileSync(secret, 'ARCHIVED_MATTER');
  const [archived, selected] = f.host.materials.freeze([secret, f.source]);
  const id = f.host.send({ id: f.id, type: 'send', text: message }, undefined, false, undefined, [
    { material: archived, sourceName: archived.name },
    { material: selected, sourceName: selected.name, heldInput: true },
  ]);
  const item = f.host.catalog.queueItem(id, f.id)!;
  const restored = f.transfer(item);
  assert.equal(restored.attachments.length, 1);
  f.send(restored.attachments);
  assert.match(f.posts[0].text, /ARCHIVED_MATTER/);
  assert.match(f.posts[1].text, /ORIGINAL/);
  assert.doesNotMatch(f.posts[1].text, /ARCHIVED_MATTER/);
});

test('A04 | an explicit edit mints only fresh branch-scoped handles from the stored bytes', (t) => {
  const f = fixture(t);
  const original = f.send(['sample.txt']);
  const input = f.posts[0];
  rmSync(f.source);
  const edited = editedMaterials(input);
  assert.ok(edited[0].kind === 'text');
  assert.equal(edited[0].text, 'ORIGINAL');
  const branch = f.session();
  const selected = f.host.draftMaterials.prepare(branch, 'edit', edited);
  assert.ok(selected);
  assert.notEqual(selected.attachments[0], original.attachments[0]);
  assert.equal(f.host.recoverDraftMaterials(branch, original, original.id).missing, 1);
});
