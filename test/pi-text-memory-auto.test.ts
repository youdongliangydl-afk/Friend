import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MEMORY_IDLE_MS, TextMemoryController } from '../src/pi/text-memory-controller';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import type { PiHost } from '../src/pi/host';
import type { Message, Session } from '../src/pi/shared';
import type { NoteInput, NoteProposal } from '../src/pi/text-memory-types';

type Model = ReturnType<PiHost['config']['model']>;
type Extractor = (input: NoteInput, config: Model) => Promise<NoteProposal[]>;

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    kind: 'chat',
    title: 'Session ' + id,
    workspace: '/ws/' + id,
    created: 1,
    updated: 1,
    model: 'test-model',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...patch,
  };
}

function message(id: string, role: Message['role'], text: string, patch: Partial<Message> = {}): Message {
  return { id, role, text, at: 1, ...patch };
}

function proposal(
  scope: NoteProposal['scope'],
  topic: string,
  text: string,
  entryIds: string[],
  kind: NoteProposal['kind'] = 'fact',
  replaces?: string,
): NoteProposal {
  return { topic, kind, text, entryIds, scope, ...(replaces ? { replaces } : {}) };
}

function reinforced(id: string, topic: string, text: string, entryIds: string[]): NoteProposal {
  return { ...proposal('global', topic, text, entryIds, 'preference'), reinforces: id };
}

function evidenceOf(note: { evidence: { sid: string; entryId: string; text: string }[] }) {
  return note.evidence.map((item) => ({ sid: item.sid, entryId: item.entryId, text: item.text }));
}

interface HostOptions {
  root: string;
  sessions: Session[];
  messages: Record<string, Message[]>;
  internal?: Record<string, string[]>;
  managed?: (s: Session) => boolean;
  delegated?: (s: Session) => boolean;
}

function createHost(options: HostOptions) {
  const sessions = new Map(options.sessions.map((item): [string, Session] => [item.id, item]));
  const queues = new Map<string, unknown[]>();
  const internal = new Map<string, Set<string>>(
    Object.entries(options.internal ?? {}).map(([id, ids]): [string, Set<string>] => [id, new Set(ids)]),
  );
  const host = {
    root: options.root,
    workerPath: '',
    config: {
      model: (profileId?: string) => ({
        model: 'test-model',
        baseUrl: 'http://localhost',
        apiKey: 'test-key',
        ...(profileId ? { profileId } : {}),
      }),
    },
    catalog: {
      sessions,
      queue: (id: string) => queues.get(id) ?? [],
      unresolved: () => [],
      eventIds: (id: string) => internal.get(id) ?? new Set<string>(),
    },
    extension: {
      ...(options.managed ? { managed: options.managed } : {}),
      ...(options.delegated ? { isDelegatedChild: options.delegated } : {}),
    },
    view: (id: string) => ({
      session: sessions.get(id),
      messages: options.messages[id] ?? [],
      delta: '',
      pending: [],
      queue: [],
      tools: [],
    }),
  } as unknown as PiHost;
  return { host, sessions, queues };
}

interface Clock {
  now: () => number;
  set: (value: number) => void;
  add: (ms: number) => void;
}

function createClock(start = Date.now() + 86_400_000): Clock {
  let current = start;
  return {
    now: () => current,
    set: (value) => {
      current = value;
    },
    add: (ms) => {
      current += ms;
    },
  };
}

interface TurnRow {
  sid: string;
  entry: string;
  project: string;
  profile: string;
  created: number;
  urgent: number;
  due: number | null;
  attempts: number;
}

function turnRows(db: DatabaseSync): TurnRow[] {
  return db.prepare('SELECT * FROM memory_turns ORDER BY rowid').all() as unknown as TurnRow[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw Error('wait timeout');
    await delay(10);
  }
}

async function waitPast(timestamp: number): Promise<void> {
  while (Date.now() <= timestamp) await delay(2);
}

function tempSetup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'text-memory-auto-'));
  const dbPath = join(dir, 'memory.db');
  const cleanups: (() => void)[] = [];
  t.after(() => {
    for (const fn of cleanups.reverse()) {
      try {
        fn();
      } catch {
        // ignore cleanup failures
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const db = new DatabaseSync(dbPath);
    return { db, book: new TextMemoryBook(db, dir) };
  };
  return { dir, open, cleanups };
}

test('default background curation waits six stable hours and writes accepted notes once', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [
      message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' }),
      message('tool-1', 'tool', 'ran shell'),
      message('a1', 'assistant', '<thinking>secret plan</thinking>Noted.', {
        entryId: 'a1',
        finalAnswer: true,
      }),
    ],
  };
  const h = createHost({ root: dir, sessions: [session('s1')], messages });
  const clock = createClock();
  const seen: { input: NoteInput; config: Model }[] = [];
  const extractor: Extractor = (input, config) => {
    seen.push({ input, config });
    return Promise.resolve([proposal('session', 'Editor', 'User likes Vim', ['u1'], 'preference')]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s = h.sessions.get('s1')!;

  controller.consumed(s, 'u1');
  controller.consumed(s, 'u1');
  assert.equal(turnRows(db).length, 1);
  assert.equal(turnRows(db)[0]!.due, null);
  controller.settled(s);
  const due = turnRows(db)[0]!.due!;
  assert.equal(due, clock.now() + MEMORY_IDLE_MS);

  clock.set(due - 1000);
  await controller.drain();
  assert.equal(seen.length, 0);
  assert.equal(book.list().length, 0);

  clock.set(due);
  await controller.drain();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.input.turns, [
    { role: 'user', entryId: 'u1', text: 'My favorite editor is Vim' },
    { role: 'assistant', entryId: 'a1', text: 'Noted.' },
  ]);
  assert.equal(seen[0]!.input.explicitEntryId, undefined);
  assert.deepEqual(seen[0]!.input.existing, []);
  assert.equal(seen[0]!.config.model, 'test-model');
  assert.equal(turnRows(db).length, 0);

  const listed = await controller.act({ op: 'list' });
  assert.equal(listed.notes.length, 1);
  const note = listed.notes[0]!;
  assert.equal(note.state, 'accepted');
  assert.equal(note.text, 'User likes Vim');
  assert.equal(note.scope, 'session');
  assert.equal(note.scopeId, 's1');
  assert.deepEqual(note.evidence, [{ sid: 's1', entryId: 'u1', text: 'My favorite editor is Vim' }]);

  await controller.drain();
  assert.equal(seen.length, 1);
  assert.equal(book.list().length, 1);
});

test('a new user message resets the six hour quiet period', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [
    message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' }),
    message('a1', 'assistant', 'Noted.', { entryId: 'a1', finalAnswer: true }),
  ];
  const messages: Record<string, Message[]> = { s1: s1Messages };
  const h = createHost({ root: dir, sessions: [session('s1')], messages });
  const clock = createClock();
  const seen: NoteInput[] = [];
  const extractor: Extractor = (input) => {
    seen.push(input);
    return Promise.resolve([
      proposal('session', 'Editor', 'User likes Vim and Neovim', ['u1', 'u2'], 'preference'),
    ]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s = h.sessions.get('s1')!;

  controller.consumed(s, 'u1');
  controller.settled(s);
  const firstDue = turnRows(db)[0]!.due!;
  assert.equal(firstDue, clock.now() + MEMORY_IDLE_MS);

  clock.add(5 * 60 * 60 * 1000);
  s1Messages.push(message('u2', 'user', 'I also use Neovim', { entryId: 'u2' }));
  controller.consumed(s, 'u2');
  controller.settled(s);
  const resetDue = clock.now() + MEMORY_IDLE_MS;
  assert.equal(resetDue, firstDue + 5 * 60 * 60 * 1000);
  assert.deepEqual(
    turnRows(db).map((row) => row.due),
    [resetDue, resetDue],
  );

  clock.set(firstDue + 1000);
  await controller.drain();
  assert.equal(seen.length, 0);

  clock.set(resetDue - 1000);
  await controller.drain();
  assert.equal(seen.length, 0);

  clock.set(resetDue);
  await controller.drain();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.turns, [
    { role: 'user', entryId: 'u1', text: 'My favorite editor is Vim' },
    { role: 'assistant', entryId: 'a1', text: 'Noted.' },
    { role: 'user', entryId: 'u2', text: 'I also use Neovim' },
  ]);
  assert.equal(turnRows(db).length, 0);
  const note = book.list()[0]!;
  assert.deepEqual(
    note.evidence.map((item) => item.entryId),
    ['u1', 'u2'],
  );
  assert.deepEqual(
    note.evidence.map((item) => item.text),
    ['My favorite editor is Vim', 'I also use Neovim'],
  );
});

test('restart restores pending turns only when due and processes each record once', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const clock = createClock();
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' })],
  };
  let calls = 0;
  const extractor: Extractor = () => {
    calls++;
    return Promise.resolve([proposal('session', 'Editor', 'User likes Vim', ['u1'], 'preference')]);
  };

  const first = open();
  cleanups.push(() => first.db.close());
  const h1 = createHost({ root: dir, sessions: [session('s1')], messages });
  const c1 = new TextMemoryController(h1.host, first.book, clock.now, extractor);
  cleanups.push(() => c1.close());
  const s1 = h1.sessions.get('s1')!;
  c1.consumed(s1, 'u1');
  c1.settled(s1);
  const due = turnRows(first.db).find((row) => row.sid === 's1')!.due!;
  assert.equal(due, clock.now() + MEMORY_IDLE_MS);
  c1.close();
  first.db.close();

  const second = open();
  cleanups.push(() => second.db.close());
  let nowValue = due - 1000;
  const h2 = createHost({ root: dir, sessions: [session('s1')], messages });
  const c2 = new TextMemoryController(h2.host, second.book, () => nowValue, extractor);
  cleanups.push(() => c2.close());
  c2.resume();
  await delay(40);
  assert.equal(calls, 0);
  assert.equal(turnRows(second.db).length, 1);
  c2.close();
  second.db.close();

  const third = open();
  cleanups.push(() => third.db.close());
  nowValue = due;
  const h3 = createHost({ root: dir, sessions: [session('s1')], messages });
  const c3 = new TextMemoryController(h3.host, third.book, () => nowValue, extractor);
  cleanups.push(() => c3.close());
  c3.resume();
  await waitFor(() => calls === 1 && third.book.list().length === 1 && turnRows(third.db).length === 0);
  const note = third.book.list()[0]!;
  assert.equal(note.state, 'accepted');
  assert.deepEqual(
    note.evidence.map((item) => item.entryId),
    ['u1'],
  );
  await delay(30);
  await c3.drain();
  assert.equal(calls, 1);
  assert.equal(third.book.list().length, 1);
  c3.close();
});

test('settled schedules only stable sessions and busy due turns defer without failing', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'Busy turn', { entryId: 'u1' })],
    s2: [message('u2', 'user', 'Quota turn', { entryId: 'u2' })],
    s3: [message('u3', 'user', 'Goal turn', { entryId: 'u3' })],
  };
  const h = createHost({
    root: dir,
    sessions: [session('s1'), session('s2'), session('s3')],
    messages,
  });
  const clock = createClock();
  let calls = 0;
  const extractor: Extractor = (input) => {
    calls++;
    const user = input.turns.find((turn) => turn.role === 'user');
    return Promise.resolve(user ? [proposal('session', 'Busy', 'Stable turn', [user.entryId])] : []);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());

  const s1 = h.sessions.get('s1')!;
  s1.status = 'running';
  controller.consumed(s1, 'u1');
  s1.status = 'idle';
  controller.settled(s1);
  const due1 = turnRows(db).find((row) => row.sid === 's1')!.due!;
  assert.equal(due1, clock.now() + MEMORY_IDLE_MS);

  const s2 = h.sessions.get('s2')!;
  s2.quota = { resetAt: 1, queuedAt: 1, state: 'waiting' };
  controller.consumed(s2, 'u2');
  controller.settled(s2);
  assert.equal(turnRows(db).find((row) => row.sid === 's2')!.due, null);

  const s3 = h.sessions.get('s3')!;
  s3.goal = { version: '1', objective: 'Ship', status: 'active', attempts: 0, updated: 1 };
  controller.consumed(s3, 'u3');
  controller.settled(s3);
  assert.equal(turnRows(db).find((row) => row.sid === 's3')!.due, null);

  clock.set(due1);
  h.queues.set('s1', ['pending']);
  await controller.drain();
  assert.equal(calls, 0);
  const deferredRow = turnRows(db).find((row) => row.sid === 's1')!;
  assert.equal(deferredRow.attempts, 0);
  assert.equal(deferredRow.urgent, 0);
  assert.equal(deferredRow.due, clock.now() + 60000);

  h.queues.delete('s1');
  const due2 = deferredRow.due!;
  clock.set(due2 - 1000);
  await controller.drain();
  assert.equal(calls, 0);
  clock.set(due2);
  await controller.drain();
  assert.equal(calls, 1);
  assert.equal(book.list().length, 1);
  assert.equal(book.list()[0]!.text, 'Stable turn');
  assert.equal(
    turnRows(db).find((row) => row.sid === 's1'),
    undefined,
  );
});

test('remember queues urgent extraction asynchronously without switches or approval', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [
      message('u1', 'user', 'Remember my editor is Vim', { entryId: 'u1' }),
      message('a1', 'assistant', 'Will remember.', { entryId: 'a1', finalAnswer: true }),
    ],
  };
  const h = createHost({ root: dir, sessions: [session('s1', { status: 'running' })], messages });
  const clock = createClock();
  const pending = deferred<NoteProposal[]>();
  let seen: { input: NoteInput; config: Model } | undefined;
  const extractor: Extractor = (input, config) => {
    seen = { input, config };
    return pending.promise;
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s = h.sessions.get('s1')!;

  assert.throws(() => controller.remember(s), /本轮没有可用的用户原话/);
  controller.consumed(s, 'u1');
  const queued = controller.remember(s);
  assert.deepEqual(queued, {
    status: 'queued',
    message: '已安排后台整理，结果可在个性化的记忆中查看。',
  });
  const row = turnRows(db)[0]!;
  assert.equal(row.urgent, 1);
  assert.equal(row.attempts, 0);
  assert.equal(row.due, clock.now());
  assert.throws(() => controller.remember(s), /该条消息已处理或不适合保存/);

  const run = controller.drain();
  assert.equal(seen?.input.explicitEntryId, 'u1');
  assert.deepEqual(seen?.input.turns, [{ role: 'user', entryId: 'u1', text: 'Remember my editor is Vim' }]);
  assert.equal(seen?.config.model, 'test-model');
  assert.equal(book.list().length, 0);

  pending.resolve([
    proposal('global', 'Editor', 'User likes Vim', ['u1'], 'preference'),
    proposal('global', 'Other', 'Entry not in source', ['a1']),
  ]);
  await run;
  assert.equal(book.list().length, 1);
  const note = book.list()[0]!;
  assert.equal(note.state, 'accepted');
  assert.equal(note.scope, 'global');
  assert.equal(note.scopeId, '*');
  assert.deepEqual(note.evidence, [{ sid: 's1', entryId: 'u1', text: 'Remember my editor is Vim' }]);
  assert.equal(turnRows(db).length, 0);
  const listed = await controller.act({ op: 'list' });
  assert.equal(listed.notes.length, 1);
  s.status = 'idle';
  assert.throws(() => controller.remember(s), /当前没有可整理的用户发言/);
});

test('assistant and ordinary sessions keep project and session memory isolated', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [message('u1', 'user', 'Ordinary project preference', { entryId: 'u1' })];
  const messages: Record<string, Message[]> = {
    s1: s1Messages,
    a3: [message('ua', 'user', 'Assistant project preference', { entryId: 'ua' })],
  };
  const h = createHost({
    root: dir,
    sessions: [
      session('s1', { workspace: '/ws/shared' }),
      session('a3', { kind: 'assistant', workspace: '/ws/shared', delegationRoot: '/deleg/root1' }),
    ],
    messages,
  });
  const clock = createClock();
  const seen = new Map<string, NoteInput>();
  const extractor: Extractor = (input) => {
    const user = input.turns.find((turn) => turn.role === 'user');
    const entry = user?.entryId ?? '';
    seen.set(entry, input);
    if (entry === 'u1') {
      return Promise.resolve([
        proposal('global', 'Global pref', 'User prefers dark mode', ['u1'], 'preference'),
        proposal('project', 'Project rule', 'Run build before commit', ['u1'], 'procedure'),
        proposal('session', 'Session fact', 'Session uses vitest', ['u1']),
      ]);
    }
    if (entry === 'ua') {
      return Promise.resolve([
        proposal('project', 'Assistant project', 'Assistant project uses cargo', ['ua'], 'procedure'),
        proposal('session', 'Assistant session', 'Assistant session detail', ['ua']),
      ]);
    }
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;
  const a3 = h.sessions.get('a3')!;

  controller.consumed(s1, 'u1');
  controller.settled(s1);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.equal(book.list().length, 3);
  assert.equal(book.list().find((item) => item.scope === 'project')?.scopeId, '/ws/shared');
  assert.equal(book.list().find((item) => item.scope === 'session')?.scopeId, 's1');

  controller.consumed(a3, 'ua');
  controller.settled(a3);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.deepEqual(
    seen.get('ua')!.existing.map((item) => item.text),
    ['User prefers dark mode'],
  );
  assert.equal(
    book.list().find((item) => item.scope === 'project' && item.scopeId === '/deleg/root1')?.text,
    'Assistant project uses cargo',
  );
  assert.equal(
    book.list().find((item) => item.scope === 'session' && item.scopeId === 'a3')?.text,
    'Assistant session detail',
  );
  assert.equal(book.list().filter((item) => item.scope === 'project').length, 2);

  s1Messages.push(message('u9', 'user', 'What did we remember?', { entryId: 'u9' }));
  controller.consumed(s1, 'u9');
  controller.settled(s1);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.deepEqual(
    seen
      .get('u9')!
      .existing.map((item) => item.text)
      .sort(),
    ['User prefers dark mode', 'Run build before commit', 'Session uses vitest'].sort(),
  );
});

test('non-standalone sessions never queue, remember or extract', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const cases: { id: string; patch: Partial<Session> }[] = [
    { id: 'arch', patch: { archived: true } },
    { id: 'task', patch: { taskId: 'task-1' } },
    { id: 'parent', patch: { parentId: 'root' } },
    { id: 'child', patch: { isChild: true } },
    { id: 'takeover', patch: { takeover: true } },
    { id: 'taskkind', patch: { kind: 'task' } },
    { id: 'managed', patch: { managed: true } },
    { id: 'delegroot', patch: { delegationRoot: '/deleg/root1' } },
    { id: 'ext-managed', patch: {} },
    { id: 'ext-child', patch: {} },
  ];
  const sessions = cases.map((item) => session(item.id, item.patch));
  const messages: Record<string, Message[]> = {};
  for (const item of cases) {
    messages[item.id] = [message('u-' + item.id, 'user', 'Remember this fact', { entryId: 'u-' + item.id })];
  }
  const h = createHost({
    root: dir,
    sessions,
    messages,
    managed: (s) => s.id === 'ext-managed',
    delegated: (s) => s.id === 'ext-child',
  });
  const clock = createClock();
  let calls = 0;
  const extractor: Extractor = () => {
    calls++;
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());

  for (const item of cases) {
    const s = h.sessions.get(item.id)!;
    s.status = 'running';
    controller.consumed(s, 'u-' + item.id);
    assert.equal(turnRows(db).filter((row) => row.sid === item.id).length, 0, item.id);
    assert.throws(() => controller.remember(s), /当前没有可整理的用户发言/, item.id);
    s.status = 'idle';
    controller.settled(s);
  }
  assert.equal(turnRows(db).length, 0);
  clock.add(MEMORY_IDLE_MS * 2);
  await controller.drain();
  assert.equal(calls, 0);
  assert.equal(book.list().length, 0);
});

test('internal events credentials attachments and special messages are never extracted', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [
    message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' }),
    message('a1', 'assistant', '<thinking>hidden chain</thinking>Noted.', {
      entryId: 'a1',
      finalAnswer: true,
    }),
    message('tool-1', 'tool', 'ran shell'),
    message('evt1', 'user', 'internal event body', { entryId: 'evt1' }),
    message('t1', 'user', 'scheduled task body', { entryId: 't1', taskOrigin: 'scheduled' }),
    message('p1', 'user', 'my password: supersecret123', { entryId: 'p1' }),
    message('k1', 'user', 'token is sk-abcdefghijklmnopqrstuvwxyz1234', { entryId: 'k1' }),
    message('att1', 'user', 'see [附件资料 "a.txt"]\ncontent\n[附件结束]', { entryId: 'att1' }),
    message('mat1', 'user', 'attached material', {
      entryId: 'mat1',
      materials: [{ name: 'a.txt', text: 'x' }],
    }),
    message('q1', 'user', 'quoted question', {
      entryId: 'q1',
      replyTo: { id: 'a1', role: 'assistant', text: 'Noted.' },
    }),
    message('r1', 'user', 'task reference', {
      entryId: 'r1',
      taskReference: { kind: 'task', id: 'task-1', title: 'Task' },
    }),
    message('w1', 'user', 'old workspace question', { entryId: 'w1', priorWorkspace: true }),
    message('e1', 'user', 'failed question', { entryId: 'e1', error: true }),
    message('g1', 'user', 'running question', { entryId: 'g1', running: true }),
    message('m1', 'user', 'empty failure', { entryId: 'm1', emptyFailure: true }),
    message('b1', 'user', 'background question', { entryId: 'b1', backgroundStart: 5 }),
    message('l1', 'user', 'tool user question', { entryId: 'l1', tool: 'run_shell' }),
    message('a2', 'assistant', 'Running tool', { entryId: 'a2', tool: 'run_shell' }),
  ];
  const h = createHost({
    root: dir,
    sessions: [session('s1', { status: 'running' })],
    messages: { s1: s1Messages },
    internal: { s1: ['evt1'] },
  });
  const clock = createClock();
  const seen: NoteInput[] = [];
  const extractor: Extractor = (input) => {
    seen.push(input);
    return Promise.resolve([
      proposal('session', 'Editor', 'User likes Vim', ['u1'], 'preference'),
      proposal('session', 'Tool', 'Tool content', ['l1']),
      proposal('session', 'Assistant', 'Assistant evidence', ['a1']),
      proposal('session', 'Secret', 'password: supersecret123', ['u1']),
      proposal('global', 'Secret topic sk-abcdefghijklmnopqrstuvwxyz1234', 'plain', ['u1']),
      proposal('global', 'Other', 'Valid second', ['u1']),
    ]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s = h.sessions.get('s1')!;

  controller.consumed(s, 'u1');
  assert.equal(turnRows(db).length, 1);

  controller.consumed(s, 'evt1');
  assert.throws(() => controller.remember(s), /本轮没有可用的用户原话/);
  controller.consumed(s, 't1');
  assert.throws(() => controller.remember(s), /本轮没有可用的用户原话/);

  const invalidEntries = ['p1', 'k1', 'att1', 'mat1', 'q1', 'r1', 'w1', 'e1', 'g1', 'm1', 'b1', 'l1'];
  for (const entry of invalidEntries) {
    controller.consumed(s, entry);
    assert.equal(turnRows(db).length, 1, entry);
    assert.throws(() => controller.remember(s), /该条消息已处理或不适合保存/, entry);
  }

  controller.consumed(s, 'u1');
  s.status = 'idle';
  controller.settled(s);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.turns, [
    { role: 'user', entryId: 'u1', text: 'My favorite editor is Vim' },
    { role: 'assistant', entryId: 'a1', text: 'Noted.' },
  ]);
  assert.deepEqual(seen[0]!.existing, []);
  assert.deepEqual(
    book
      .list()
      .map((item) => item.text)
      .sort(),
    ['User likes Vim', 'Valid second'],
  );
  for (const note of book.list()) {
    assert.equal(note.state, 'accepted');
    assert.deepEqual(
      note.evidence.map((item) => item.entryId),
      ['u1'],
    );
    assert.equal(note.evidence[0]!.text, 'My favorite editor is Vim');
  }
  assert.equal(turnRows(db).length, 0);
});

test('an ineligible attachment starts a new quiet period and remember cannot reuse earlier input', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [
      message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' }),
      message('att1', 'user', 'see [附件资料 "a.txt"]', { entryId: 'att1' }),
    ],
  };
  const h = createHost({ root: dir, sessions: [session('s1')], messages });
  const clock = createClock();
  const seen: NoteInput[] = [];
  const extractor: Extractor = (input) => {
    seen.push(input);
    return Promise.resolve([proposal('session', 'Editor', 'User likes Vim', ['u1'], 'preference')]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s = h.sessions.get('s1')!;

  controller.consumed(s, 'u1');
  controller.settled(s);
  const firstDue = turnRows(db)[0]!.due!;
  assert.equal(firstDue, clock.now() + MEMORY_IDLE_MS);

  clock.add(5 * 60 * 60 * 1000);
  controller.consumed(s, 'att1');
  assert.equal(turnRows(db).length, 1);
  assert.equal(turnRows(db)[0]!.due, null);
  s.status = 'running';
  assert.throws(() => controller.remember(s), /该条消息已处理或不适合保存/);
  s.status = 'idle';
  controller.settled(s);
  const resetDue = clock.now() + MEMORY_IDLE_MS;
  assert.equal(turnRows(db)[0]!.due, resetDue);

  clock.set(firstDue + 1000);
  await controller.drain();
  assert.equal(seen.length, 0);
  clock.set(resetDue - 1000);
  await controller.drain();
  assert.equal(seen.length, 0);
  clock.set(resetDue);
  await controller.drain();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.turns, [{ role: 'user', entryId: 'u1', text: 'My favorite editor is Vim' }]);
  assert.equal(book.list().length, 1);
});

test('failed extractions retry with backoff and give up after four attempts', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'Recover this preference', { entryId: 'u1' })],
    s2: [message('u2', 'user', 'Never recover this turn', { entryId: 'u2' })],
  };
  const h = createHost({
    root: dir,
    sessions: [session('s1'), session('s2')],
    messages,
  });
  const clock = createClock();
  let s1Calls = 0;
  let s2Calls = 0;
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId;
    if (entry === 'u1') {
      s1Calls++;
      if (s1Calls === 1) return Promise.reject(Error('model down'));
      return Promise.resolve([proposal('session', 'Editor', 'Recovered note', ['u1'], 'preference')]);
    }
    s2Calls++;
    return Promise.reject(Error('still down'));
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;

  controller.consumed(s1, 'u1');
  controller.settled(s1);
  const due1 = turnRows(db).find((row) => row.sid === 's1')!.due!;
  clock.set(due1);
  await controller.drain();
  assert.equal(s1Calls, 1);
  const failed = turnRows(db).find((row) => row.sid === 's1')!;
  assert.equal(failed.attempts, 1);
  assert.equal(failed.due, due1 + 30000);
  assert.equal(book.list().length, 0);

  clock.set(failed.due! - 1000);
  await controller.drain();
  assert.equal(s1Calls, 1);
  clock.set(failed.due!);
  await controller.drain();
  assert.equal(s1Calls, 2);
  assert.equal(book.list().length, 1);
  assert.equal(book.list()[0]!.text, 'Recovered note');
  assert.equal(
    turnRows(db).some((row) => row.sid === 's1'),
    false,
  );

  const s2 = h.sessions.get('s2')!;
  controller.consumed(s2, 'u2');
  controller.settled(s2);
  const s2Start = clock.now();
  const s2Due = turnRows(db).find((row) => row.sid === 's2')!.due!;
  assert.equal(s2Due, s2Start + MEMORY_IDLE_MS);
  const backoff = [30000, 120000, 480000];
  clock.set(s2Due);
  for (let index = 0; index < backoff.length; index++) {
    await controller.drain();
    assert.equal(s2Calls, index + 1);
    const row = turnRows(db).find((item) => item.sid === 's2')!;
    assert.equal(row.attempts, index + 1);
    assert.equal(row.due, clock.now() + backoff[index]!);
    clock.set(row.due!);
  }
  await controller.drain();
  assert.equal(s2Calls, 4);
  assert.equal(
    turnRows(db).some((row) => row.sid === 's2'),
    false,
  );
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.equal(s2Calls, 4);
  assert.equal(book.list().length, 1);
});

test('late extraction results do not overwrite user edits', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'Actually I switched to Emacs', { entryId: 'u1' })],
    s2: [message('u2', 'user', 'Use spaces for indentation', { entryId: 'u2' })],
  };
  const note = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Editor',
    kind: 'preference',
    text: 'User likes Vim',
    state: 'accepted',
    evidence: [],
  });
  await waitPast(note.updatedAt);
  const clock = createClock();
  const h = createHost({
    root: dir,
    sessions: [session('s1'), session('s2')],
    messages,
  });
  const first = deferred<NoteProposal[]>();
  const second = deferred<NoteProposal[]>();
  const snapshots = new Map<string, NoteInput>();
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId ?? '';
    snapshots.set(entry, input);
    return entry === 'u1' ? first.promise : second.promise;
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;
  const s2 = h.sessions.get('s2')!;

  const rowStart = Date.now();
  clock.set(rowStart);
  assert.ok(note.updatedAt < rowStart);
  controller.consumed(s1, 'u1');
  controller.settled(s1);
  const due1 = turnRows(db).find((row) => row.sid === 's1')!.due!;
  assert.equal(due1, rowStart + MEMORY_IDLE_MS);
  clock.set(due1);
  const run = controller.drain();
  assert.equal(snapshots.get('u1')?.existing.find((item) => item.id === note.id)?.text, 'User likes Vim');
  await waitPast(rowStart);
  const edited = await controller.act({
    op: 'edit',
    id: note.id,
    version: note.version,
    text: 'User likes Emacs',
  });
  assert.equal(edited.notes.find((item) => item.id === note.id)!.version, note.version + 1);
  assert.ok(book.get(note.id)!.updatedAt > rowStart);
  first.resolve([
    proposal('global', 'Editor', 'User likes Vim', ['u1'], 'preference', note.id),
    proposal('global', 'Editor', 'Editor duplicate topic', ['u1'], 'fact'),
    proposal('global', 'Language', 'User speaks Chinese', ['u1'], 'fact'),
  ]);
  await run;

  const after = book.get(note.id)!;
  assert.equal(after.text, 'User likes Emacs');
  assert.equal(after.version, note.version + 1);
  assert.equal(
    book.list().some((item) => item.text === 'User likes Vim'),
    false,
  );
  assert.equal(
    book.list().some((item) => item.text === 'Editor duplicate topic'),
    false,
  );
  const language = book.list().find((item) => item.text === 'User speaks Chinese')!;
  assert.equal(language.state, 'accepted');
  assert.equal(language.scope, 'global');
  assert.equal(language.scopeId, '*');
  assert.deepEqual(
    language.evidence.map((item) => item.entryId),
    ['u1'],
  );
  assert.equal(turnRows(db).length, 0);

  const note2 = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Indentation',
    kind: 'preference',
    text: 'User likes tabs',
    state: 'accepted',
    evidence: [],
  });
  await waitPast(note2.updatedAt);
  const row2Start = Date.now();
  clock.set(row2Start);
  assert.ok(note2.updatedAt < row2Start);
  controller.consumed(s2, 'u2');
  controller.settled(s2);
  const due2 = turnRows(db).find((row) => row.sid === 's2')!.due!;
  assert.equal(due2, row2Start + MEMORY_IDLE_MS);
  await waitPast(row2Start);
  const edited2 = await controller.act({
    op: 'edit',
    id: note2.id,
    version: note2.version,
    text: 'User likes spaces',
  });
  assert.equal(edited2.notes.find((item) => item.id === note2.id)!.version, note2.version + 1);
  assert.ok(book.get(note2.id)!.updatedAt > row2Start);
  clock.set(due2);
  const run2 = controller.drain();
  assert.equal(snapshots.get('u2')?.existing.find((item) => item.id === note2.id)?.text, 'User likes spaces');
  second.resolve([
    proposal('global', 'Indentation', 'User likes tabs', ['u2'], 'preference', note2.id),
    proposal('global', 'Indentation', 'Indentation duplicate', ['u2'], 'fact'),
    proposal('global', 'Region', 'User is in UTC+8', ['u2'], 'fact'),
  ]);
  await run2;

  const after2 = book.get(note2.id)!;
  assert.equal(after2.text, 'User likes spaces');
  assert.equal(after2.version, note2.version + 1);
  assert.equal(
    book.list().some((item) => item.text === 'User likes tabs'),
    false,
  );
  assert.equal(
    book.list().some((item) => item.text === 'Indentation duplicate'),
    false,
  );
  const region = book.list().find((item) => item.text === 'User is in UTC+8')!;
  assert.equal(region.state, 'accepted');
  assert.equal(region.scopeId, '*');
  assert.deepEqual(
    region.evidence.map((item) => item.entryId),
    ['u2'],
  );
  assert.equal(turnRows(db).length, 0);
});

test('corrections follow source time across sessions and manual edits persist across restarts', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const clock = createClock(Date.now() - MEMORY_IDLE_MS);
  const sessions = ['a', 'b', 'c', 'd'].map((id) => session(id));
  const messages = Object.fromEntries(
    sessions.map(({ id }) => [id, [message(id, 'user', 'My editor is ' + id, { entryId: id })]]),
  );
  const { host } = createHost({ root: dir, sessions, messages });
  const extract: Extractor = async ({ turns, existing }) => {
    const turn = turns[0];
    return [proposal('global', 'Editor', turn.text, [turn.entryId], 'preference', existing[0]?.id)];
  };
  const controller = new TextMemoryController(host, book, clock.now, extract);
  cleanups.push(() => controller.close());
  for (const s of sessions.slice(0, 2)) {
    controller.consumed(s, s.id);
    controller.settled(s);
    clock.add(100);
  }
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  await controller.drain();
  const latest = book.list()[0];
  assert.equal(latest.version, 2);
  assert.equal(latest.text, 'My editor is b');
  assert.deepEqual(
    latest.evidence.map((entry) => entry.sid),
    ['b'],
  );
  assert.equal(book.history(latest.id)[0].evidence[0].sid, 'a');
  await controller.act({ op: 'edit', id: latest.id, version: 2, text: 'My editor is custom' });
  controller.close();
  db.close();

  const reopened = open();
  cleanups.push(() => reopened.db.close());
  const next = new TextMemoryController(host, reopened.book, clock.now, extract);
  cleanups.push(() => next.close());
  clock.add(1000);
  next.consumed(sessions[2], 'c');
  next.settled(sessions[2]);
  clock.add(MEMORY_IDLE_MS);
  await next.drain();
  assert.equal(reopened.book.get(latest.id)?.text, 'My editor is custom');
  assert.equal(reopened.book.get(latest.id)?.manual, true);
  assert.deepEqual(reopened.book.get(latest.id)?.evidence, []);
  sessions[3].status = 'running';
  next.consumed(sessions[3], 'd');
  next.remember(sessions[3]);
  await next.drain();
  assert.equal(reopened.book.get(latest.id)?.text, 'My editor is d');
});

test('transcript changes invalidate in-flight evidence before persistence', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s = session('a');
  const turn = message('u', 'user', 'I like Vim', { entryId: 'u' });
  const { host } = createHost({ root: dir, sessions: [s], messages: { a: [turn] } });
  const clock = createClock();
  const controller = new TextMemoryController(host, book, clock.now, async () => {
    turn.text = 'I changed my mind';
    return [proposal('global', 'Editor', 'I like Vim', ['u'], 'preference')];
  });
  cleanups.push(() => controller.close());
  controller.consumed(s, 'u');
  controller.settled(s);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.deepEqual(book.list(), []);
});

test('an accepted global preference works immediately, ordinary and assistant evidence counts only show provenance', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' })];
  const messages: Record<string, Message[]> = {
    s1: s1Messages,
    a3: [message('ua', 'user', 'Yes, Vim is still my editor', { entryId: 'ua' })],
  };
  const h = createHost({
    root: dir,
    sessions: [
      session('s1', { workspace: '/ws/s1' }),
      session('a3', { kind: 'assistant', workspace: '/ws/s1', delegationRoot: '/deleg/root1' }),
    ],
    messages,
  });
  const clock = createClock();
  let noteId = '';
  const seen = new Map<string, NoteInput>();
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId ?? '';
    seen.set(entry, input);
    if (entry === 'u1') {
      return Promise.resolve([proposal('global', 'Editor', 'User likes Vim', ['u1'], 'preference')]);
    }
    if (entry === 'ua' || entry === 'u2') {
      const target = input.existing.find((item) => item.id === noteId);
      if (!target) return Promise.resolve([]);
      return Promise.resolve([reinforced(target.id, target.topic, target.text, [entry])]);
    }
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;
  const a3 = h.sessions.get('a3')!;
  const base = clock.now();

  controller.consumed(s1, 'u1');
  controller.settled(s1);
  const due1 = turnRows(db).find((row) => row.sid === 's1')!.due!;
  assert.equal(due1, base + MEMORY_IDLE_MS);
  clock.set(due1);
  await controller.drain();

  let note = book.list()[0]!;
  noteId = note.id;
  assert.equal(note.scope, 'global');
  assert.equal(note.kind, 'preference');
  assert.equal(note.text, 'User likes Vim');
  assert.deepEqual(evidenceOf(note), [{ sid: 's1', entryId: 'u1', text: 'My favorite editor is Vim' }]);
  let listed = await controller.act({ op: 'list' });
  assert.deepEqual(listed.notes.find((item) => item.id === noteId)!.profile, {
    sources: 1,
    conversations: 1,
    assistant: false,
  });

  const dueA = due1 + 1000;
  clock.set(dueA);
  controller.consumed(a3, 'ua');
  controller.settled(a3);
  assert.equal(turnRows(db).find((row) => row.sid === 'a3')!.due, dueA + MEMORY_IDLE_MS);
  clock.set(dueA + MEMORY_IDLE_MS - 1000);
  await controller.drain();
  assert.equal(book.get(noteId)!.version, 1);

  clock.set(dueA + MEMORY_IDLE_MS);
  await controller.drain();
  note = book.get(noteId)!;
  assert.equal(seen.get('ua')!.existing.find((item) => item.id === noteId)?.scope, 'global');
  assert.ok(note.version > 1);
  assert.deepEqual(evidenceOf(note), [
    { sid: 's1', entryId: 'u1', text: 'My favorite editor is Vim' },
    { sid: 'a3', entryId: 'ua', text: 'Yes, Vim is still my editor' },
  ]);
  listed = await controller.act({ op: 'list' });
  assert.deepEqual(listed.notes.find((item) => item.id === noteId)!.profile, {
    sources: 2,
    conversations: 2,
    assistant: true,
  });

  const dueU = dueA + MEMORY_IDLE_MS + 1000;
  clock.set(dueU);
  s1Messages.push(message('u2', 'user', 'Honestly Vim is still my editor', { entryId: 'u2' }));
  controller.consumed(s1, 'u2');
  controller.settled(s1);
  const resetDue = turnRows(db).find((row) => row.sid === 's1')!.due!;
  assert.equal(resetDue, dueU + MEMORY_IDLE_MS);
  clock.set(resetDue);
  await controller.drain();

  note = book.get(noteId)!;
  assert.equal(note.text, 'User likes Vim');
  assert.deepEqual(evidenceOf(note), [
    { sid: 's1', entryId: 'u1', text: 'My favorite editor is Vim' },
    { sid: 'a3', entryId: 'ua', text: 'Yes, Vim is still my editor' },
    { sid: 's1', entryId: 'u2', text: 'Honestly Vim is still my editor' },
  ]);
  listed = await controller.act({ op: 'list' });
  assert.deepEqual(listed.notes.find((item) => item.id === noteId)!.profile, {
    sources: 3,
    conversations: 2,
    assistant: true,
  });
  assert.equal(book.list().length, 1);
  assert.equal(turnRows(db).length, 0);
});

test('reinforcement rejects stale versions mismatched scope kinds manual targets and older evidence', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const clock = createClock();
  const base = clock.now();
  const projectTarget = book.apply({
    scope: 'project',
    scopeId: '/ws/s1',
    topic: 'Project editor',
    kind: 'preference',
    text: 'Project editor pref',
    state: 'accepted',
    evidence: [{ sid: 'sp', entryId: 'ep', text: 'Prior project preference' }],
    sourceAt: 1,
  });
  const factTarget = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Fact editor',
    kind: 'fact',
    text: 'Global editor fact',
    state: 'accepted',
    evidence: [{ sid: 'sf', entryId: 'ef', text: 'Prior fact' }],
    sourceAt: 1,
  });
  const manualTarget = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Manual editor',
    kind: 'preference',
    text: 'User likes Emacs',
    state: 'accepted',
    manual: true,
    evidence: [],
    sourceAt: 1,
  });
  const olderTarget = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Older editor',
    kind: 'preference',
    text: 'User likes Vim',
    state: 'accepted',
    evidence: [{ sid: 'so', entryId: 'eo', text: 'Earlier Vim' }],
    sourceAt: base + 100000,
  });
  const staleTarget = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Stale editor',
    kind: 'preference',
    text: 'User likes Vim',
    state: 'accepted',
    evidence: [{ sid: 'ss', entryId: 'es', text: 'Earlier stale' }],
    sourceAt: 1,
  });
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' })],
  };
  const h = createHost({ root: dir, sessions: [session('s1')], messages });
  const extractor: Extractor = (input) => {
    assert.ok(input.existing.some((item) => item.id === staleTarget.id));
    book.apply({
      id: staleTarget.id,
      version: staleTarget.version,
      scope: 'global',
      scopeId: '*',
      topic: staleTarget.topic,
      kind: 'preference',
      text: 'User likes Neovim',
      state: 'accepted',
      evidence: staleTarget.evidence,
      sourceAt: staleTarget.sourceAt,
    });
    return Promise.resolve([
      reinforced(projectTarget.id, 'Project editor', 'Project editor choice', ['u1']),
      reinforced(factTarget.id, 'Fact editor', 'User prefers dark editor', ['u1']),
      reinforced(manualTarget.id, 'Manual editor', 'User likes Vim', ['u1']),
      reinforced(olderTarget.id, 'Older editor', 'User likes Vim and Neovim', ['u1']),
      reinforced(staleTarget.id, 'Stale editor', 'User likes Vim', ['u1']),
    ]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;

  controller.consumed(s1, 'u1');
  controller.settled(s1);
  const due = turnRows(db)[0]!.due!;
  assert.equal(due, base + MEMORY_IDLE_MS);
  clock.set(due);
  await controller.drain();

  const expectUnchanged = (id: string, version: number, text: string, evidence: unknown[]) => {
    const note = book.get(id)!;
    assert.equal(note.version, version);
    assert.equal(note.text, text);
    assert.deepEqual(note.evidence, evidence);
  };
  expectUnchanged(projectTarget.id, projectTarget.version, projectTarget.text, projectTarget.evidence);
  expectUnchanged(factTarget.id, factTarget.version, factTarget.text, factTarget.evidence);
  expectUnchanged(manualTarget.id, manualTarget.version, manualTarget.text, manualTarget.evidence);
  expectUnchanged(olderTarget.id, olderTarget.version, olderTarget.text, olderTarget.evidence);
  const stale = book.get(staleTarget.id)!;
  assert.equal(stale.version, staleTarget.version + 1);
  assert.equal(stale.text, 'User likes Neovim');
  assert.deepEqual(stale.evidence, staleTarget.evidence);
  assert.equal(book.list().length, 5);
  assert.equal(turnRows(db).length, 0);
});

test('manual edits outrank later reinforcement and forget requires the current version', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const messages: Record<string, Message[]> = {
    s1: [message('u1', 'user', 'My favorite editor is Vim', { entryId: 'u1' })],
    a3: [message('ua', 'user', 'Yes, Vim is still my editor', { entryId: 'ua' })],
  };
  const h = createHost({
    root: dir,
    sessions: [session('s1'), session('a3', { kind: 'assistant', delegationRoot: '/deleg/root1' })],
    messages,
  });
  const clock = createClock();
  let reinforcementSeen = 0;
  const seen = new Map<string, NoteInput>();
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId ?? '';
    seen.set(entry, input);
    if (entry === 'u1') {
      return Promise.resolve([proposal('global', 'Editor', 'User likes Vim', ['u1'], 'preference')]);
    }
    if (entry === 'ua') {
      const target = input.existing.find((item) => item.topic === 'Editor' && item.kind === 'preference');
      if (!target) return Promise.resolve([]);
      reinforcementSeen++;
      return Promise.resolve([reinforced(target.id, 'Editor', 'User likes Vim', ['ua'])]);
    }
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;
  const a3 = h.sessions.get('a3')!;

  controller.consumed(s1, 'u1');
  controller.settled(s1);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  const created = book.list()[0]!;
  assert.equal(created.text, 'User likes Vim');
  assert.equal(created.version, 1);

  await controller.act({
    op: 'edit',
    id: created.id,
    version: created.version,
    text: 'User likes Emacs',
  });
  const edited = book.get(created.id)!;
  assert.equal(edited.text, 'User likes Emacs');
  assert.equal(edited.version, created.version + 1);
  assert.equal(edited.manual, true);
  assert.deepEqual(edited.evidence, []);
  const manualList = await controller.act({ op: 'list' });
  assert.deepEqual(manualList.notes.find((item) => item.id === created.id)!.profile, {
    sources: 0,
    conversations: 0,
    assistant: false,
  });

  clock.add(1000);
  controller.consumed(a3, 'ua');
  controller.settled(a3);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
  assert.equal(reinforcementSeen, 1);
  assert.equal(seen.get('ua')!.existing.find((item) => item.id === created.id)?.manual, true);
  const kept = book.get(created.id)!;
  assert.equal(kept.text, 'User likes Emacs');
  assert.equal(kept.version, edited.version);
  assert.equal(kept.manual, true);
  assert.deepEqual(kept.evidence, []);
  assert.equal(book.list().length, 1);

  assert.ok(book.recall('editor', 's1', '/ws/s1')?.includes('User likes Emacs'));
  await assert.rejects(() => controller.act({ op: 'forget', id: created.id, version: edited.version - 1 }));
  assert.equal(book.get(created.id)?.text, 'User likes Emacs');
  assert.ok(book.recall('editor', 's1', '/ws/s1')?.includes('User likes Emacs'));

  await controller.act({ op: 'forget', id: created.id, version: edited.version });
  assert.equal(book.get(created.id), undefined);
  assert.equal(book.recall('editor', 's1', '/ws/s1'), undefined);
  assert.equal((await controller.act({ op: 'list' })).notes.length, 0);
  assert.equal(turnRows(db).length, 0);
});
