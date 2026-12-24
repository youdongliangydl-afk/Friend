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
import type { NoteInput, NoteProposal, TextNote } from '../src/pi/text-memory-types';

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
): NoteProposal {
  return { topic, kind, text, entryIds, scope };
}

function promote(
  promotes: string,
  scope: NoteProposal['scope'],
  topic: string,
  text: string,
  entryIds: string[],
  kind: NoteProposal['kind'] = 'preference',
): NoteProposal {
  return { topic, kind, text, entryIds, scope, promotes };
}

function evidenceOf(note: TextNote) {
  return note.evidence.map((item) => ({ sid: item.sid, entryId: item.entryId, text: item.text }));
}

interface HostOptions {
  root: string;
  sessions: Session[];
  messages: Record<string, Message[]>;
}

function createHost(options: HostOptions) {
  const sessions = new Map(options.sessions.map((item): [string, Session] => [item.id, item]));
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
      queue: () => [],
      unresolved: () => [],
      eventIds: () => new Set<string>(),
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
  return { host, sessions };
}

function createClock(start = Date.now() + 86_400_000) {
  let current = start;
  return {
    now: () => current,
    add: (ms: number) => {
      current += ms;
    },
  };
}

function tempSetup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'text-memory-promote-'));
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

async function extractTurn(
  controller: TextMemoryController,
  clock: { add(ms: number): void },
  s: Session,
  messages: Message[],
  entryId: string,
  text: string,
): Promise<void> {
  messages.push(message(entryId, 'user', text, { entryId }));
  controller.consumed(s, entryId);
  controller.settled(s);
  clock.add(MEMORY_IDLE_MS);
  await controller.drain();
}

test('promotes session note to project then global keeping id and merging new evidence', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [];
  const s2Messages: Message[] = [];
  const h = createHost({
    root: dir,
    sessions: [session('s1', { workspace: '/ws/app' }), session('s2', { workspace: '/ws/app' })],
    messages: { s1: s1Messages, s2: s2Messages },
  });
  const clock = createClock();
  let noteId = '';
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId ?? '';
    if (entry === 'u1') {
      return Promise.resolve([proposal('session', 'Editor', 'User uses Vim', ['u1'], 'preference')]);
    }
    if (entry === 'u2') {
      assert.ok(
        input.existing.some((item) => item.id === noteId && item.scope === 'session'),
        'session note is visible before project promotion',
      );
      return Promise.resolve([promote(noteId, 'project', 'Editor', 'User uses Vim', ['u2'])]);
    }
    if (entry === 'v1') {
      assert.ok(
        input.existing.some((item) => item.id === noteId && item.scope === 'project'),
        'project note is visible before global promotion',
      );
      return Promise.resolve([promote(noteId, 'global', 'Editor', 'User uses Vim', ['v1'])]);
    }
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;
  const s2 = h.sessions.get('s2')!;

  await extractTurn(controller, clock, s1, s1Messages, 'u1', 'My editor is Vim');
  const created = book.list()[0]!;
  noteId = created.id;
  assert.equal(created.scope, 'session');
  assert.equal(created.scopeId, 's1');
  assert.equal(created.kind, 'preference');
  assert.deepEqual(evidenceOf(created), [{ sid: 's1', entryId: 'u1', text: 'My editor is Vim' }]);

  // A single new user statement is enough to promote; no repetition count is required.
  await extractTurn(controller, clock, s1, s1Messages, 'u2', 'Vim is also my editor in this project');
  const projectNote = book.get(noteId)!;
  assert.ok(projectNote, 'promotion keeps the same note id');
  assert.equal(projectNote.scope, 'project');
  assert.equal(projectNote.scopeId, '/ws/app');
  assert.ok(projectNote.version > created.version);
  assert.deepEqual(evidenceOf(projectNote), [
    { sid: 's1', entryId: 'u1', text: 'My editor is Vim' },
    { sid: 's1', entryId: 'u2', text: 'Vim is also my editor in this project' },
  ]);
  assert.equal(book.list().length, 1);
  assert.equal(
    book.list().some((item) => item.scope === 'session'),
    false,
  );

  await extractTurn(controller, clock, s2, s2Messages, 'v1', 'Vim is still my editor here');
  const globalNote = book.get(noteId)!;
  assert.ok(globalNote, 'global promotion keeps the same note id');
  assert.equal(globalNote.scope, 'global');
  assert.equal(globalNote.scopeId, '*');
  assert.equal(globalNote.kind, 'preference');
  assert.ok(globalNote.version > projectNote.version);
  assert.deepEqual(evidenceOf(globalNote), [
    { sid: 's1', entryId: 'u1', text: 'My editor is Vim' },
    { sid: 's1', entryId: 'u2', text: 'Vim is also my editor in this project' },
    { sid: 's2', entryId: 'v1', text: 'Vim is still my editor here' },
  ]);
  assert.equal(book.list().length, 1);
});

test('promotion does not leak broader-scope notes seen during extraction', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [];
  const h = createHost({
    root: dir,
    sessions: [session('s1', { workspace: '/ws/app' })],
    messages: { s1: s1Messages },
  });
  const clock = createClock();
  const globalOld = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Editor',
    kind: 'preference',
    text: 'Global old editor note',
    state: 'accepted',
    evidence: [{ sid: 's9', entryId: 'g1', text: 'Other session old statement' }],
    sourceAt: 1,
  });
  const sessionNote = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Editor',
    kind: 'preference',
    text: 'Session editor note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e1', text: 'Earlier session statement' }],
    sourceAt: 1,
  });
  let sawGlobal = false;
  const extractor: Extractor = (input) => {
    sawGlobal = input.existing.some((item) => item.id === globalOld.id && item.scope === 'global');
    return Promise.resolve([promote(sessionNote.id, 'project', 'Editor', 'Project editor note', ['u1'])]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;

  await extractTurn(controller, clock, s1, s1Messages, 'u1', 'I keep using Vim in this project');
  assert.equal(sawGlobal, true);

  const promoted = book.get(sessionNote.id)!;
  assert.equal(promoted.scope, 'project');
  assert.equal(promoted.scopeId, '/ws/app');
  assert.deepEqual(evidenceOf(promoted), [
    { sid: 's1', entryId: 'e1', text: 'Earlier session statement' },
    { sid: 's1', entryId: 'u1', text: 'I keep using Vim in this project' },
  ]);
  assert.notEqual(promoted.text, globalOld.text);
  assert.equal(
    evidenceOf(promoted).some((item) => item.sid === 's9' || item.entryId === 'g1'),
    false,
  );
  const keptGlobal = book.get(globalOld.id)!;
  assert.equal(keptGlobal.scope, 'global');
  assert.equal(keptGlobal.text, globalOld.text);
  assert.deepEqual(evidenceOf(keptGlobal), evidenceOf(globalOld));
  assert.equal(book.list().length, 2);
});

test('promotion rejects ineligible sources stale versions illegal scopes and old evidence', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [];
  const h = createHost({
    root: dir,
    sessions: [session('s1', { workspace: '/ws/app' })],
    messages: { s1: s1Messages },
  });
  const clock = createClock();
  const checkpoint = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Checkpoint',
    kind: 'checkpoint',
    text: 'Checkpoint note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-cp', text: 'Checkpoint statement' }],
    sourceAt: 1,
  });
  const manual = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Manual',
    kind: 'preference',
    text: 'User likes Emacs',
    state: 'accepted',
    manual: true,
    evidence: [],
    sourceAt: 1,
  });
  const stale = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Stale',
    kind: 'preference',
    text: 'Stale original',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-stale', text: 'Stale statement' }],
    sourceAt: 1,
  });
  const otherSession = book.apply({
    scope: 'session',
    scopeId: 's2',
    topic: 'OtherSession',
    kind: 'preference',
    text: 'Other session note',
    state: 'accepted',
    evidence: [{ sid: 's2', entryId: 'e-os', text: 'Other session statement' }],
    sourceAt: 1,
  });
  const wrongProject = book.apply({
    scope: 'project',
    scopeId: '/ws/other',
    topic: 'OtherProject',
    kind: 'preference',
    text: 'Other project note',
    state: 'accepted',
    evidence: [{ sid: 's2', entryId: 'e-op', text: 'Other project statement' }],
    sourceAt: 1,
  });
  const skipped = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Skip',
    kind: 'preference',
    text: 'Skip note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-skip', text: 'Skip statement' }],
    sourceAt: 1,
  });
  const globalSource = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'GlobalSource',
    kind: 'preference',
    text: 'Global source note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-gs', text: 'Global statement' }],
    sourceAt: 1,
  });
  const wrongTopic = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Editor',
    kind: 'preference',
    text: 'Editor note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-wt', text: 'Editor statement' }],
    sourceAt: 1,
  });
  const wrongKind = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'KindSource',
    kind: 'preference',
    text: 'Kind note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-wk', text: 'Kind statement' }],
    sourceAt: 1,
  });
  const oldEvidence = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'OldEvidence',
    kind: 'preference',
    text: 'Old evidence note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'old-entry', text: 'Old evidence text' }],
    sourceAt: 1,
  });
  const sameScope = book.apply({
    scope: 'project',
    scopeId: '/ws/app',
    topic: 'SameScope',
    kind: 'preference',
    text: 'Same scope note',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-ss', text: 'Same scope statement' }],
    sourceAt: 1,
  });
  const extractor: Extractor = (input) => {
    assert.ok(input.existing.some((item) => item.id === stale.id));
    book.apply({
      id: stale.id,
      version: stale.version,
      scope: 'session',
      scopeId: 's1',
      topic: 'Stale',
      kind: 'preference',
      text: 'Stale edited',
      state: 'accepted',
      evidence: stale.evidence,
      sourceAt: stale.sourceAt,
    });
    return Promise.resolve([
      promote(checkpoint.id, 'project', 'Checkpoint', 'Checkpoint promoted', ['u1'], 'checkpoint'),
      promote(manual.id, 'project', 'Manual', 'User likes Vim', ['u1']),
      promote(stale.id, 'project', 'Stale', 'Stale promoted', ['u1']),
      promote(otherSession.id, 'project', 'OtherSession', 'Other session promoted', ['u1']),
      promote(wrongProject.id, 'global', 'OtherProject', 'Other project promoted', ['u1']),
      promote(skipped.id, 'global', 'Skip', 'Skip promoted', ['u1']),
      promote(globalSource.id, 'project', 'GlobalSource', 'Global source promoted', ['u1']),
      promote(wrongTopic.id, 'project', 'Favourite editor', 'Wrong topic promoted', ['u1']),
      promote(wrongKind.id, 'project', 'KindSource', 'Wrong kind promoted', ['u1'], 'fact'),
      promote(oldEvidence.id, 'project', 'OldEvidence', 'Old evidence promoted', ['old-entry']),
      promote(sameScope.id, 'project', 'SameScope', 'Same scope promoted', ['u1']),
    ]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;

  await extractTurn(controller, clock, s1, s1Messages, 'u1', 'My editor is Vim');

  const kept = (id: string, scope: NoteProposal['scope'], scopeId: string) => {
    const note = book.get(id)!;
    assert.equal(note.scope, scope, id);
    assert.equal(note.scopeId, scopeId, id);
    return note;
  };
  assert.equal(book.list().length, 11);
  assert.equal(kept(checkpoint.id, 'session', 's1').text, 'Checkpoint note');
  assert.equal(kept(checkpoint.id, 'session', 's1').version, checkpoint.version);
  assert.equal(kept(manual.id, 'session', 's1').text, 'User likes Emacs');
  assert.equal(kept(manual.id, 'session', 's1').version, manual.version);
  const staleNow = kept(stale.id, 'session', 's1');
  assert.equal(staleNow.text, 'Stale edited');
  assert.equal(staleNow.version, stale.version + 1);
  assert.equal(kept(otherSession.id, 'session', 's2').text, 'Other session note');
  assert.equal(kept(wrongProject.id, 'project', '/ws/other').text, 'Other project note');
  assert.equal(kept(skipped.id, 'session', 's1').text, 'Skip note');
  assert.equal(kept(globalSource.id, 'global', '*').text, 'Global source note');
  assert.equal(kept(wrongTopic.id, 'session', 's1').text, 'Editor note');
  assert.equal(kept(wrongKind.id, 'session', 's1').text, 'Kind note');
  assert.equal(kept(oldEvidence.id, 'session', 's1').text, 'Old evidence note');
  assert.equal(kept(sameScope.id, 'project', '/ws/app').text, 'Same scope note');
  assert.deepEqual(evidenceOf(book.get(wrongTopic.id)!), evidenceOf(wrongTopic));
});

test('promotion refuses targets whose topic already exists in the target scope', async (t) => {
  const { dir, open, cleanups } = tempSetup(t);
  const { db, book } = open();
  cleanups.push(() => db.close());
  const s1Messages: Message[] = [];
  const h = createHost({
    root: dir,
    sessions: [session('s1', { workspace: '/ws/app' })],
    messages: { s1: s1Messages },
  });
  const clock = createClock();
  const sessionNote = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Shared',
    kind: 'preference',
    text: 'Session shared',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e-a', text: 'Session old' }],
    sourceAt: 1,
  });
  const projectSame = book.apply({
    scope: 'project',
    scopeId: '/ws/app',
    topic: 'Shared',
    kind: 'preference',
    text: 'Project shared already',
    state: 'accepted',
    evidence: [{ sid: 's2', entryId: 'e-b', text: 'Project old' }],
    sourceAt: 1,
  });
  const projectNote = book.apply({
    scope: 'project',
    scopeId: '/ws/app',
    topic: 'Promote me',
    kind: 'preference',
    text: 'Project promote me',
    state: 'accepted',
    evidence: [{ sid: 's2', entryId: 'e-c', text: 'Project promote old' }],
    sourceAt: 1,
  });
  const globalSame = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Promote me',
    kind: 'preference',
    text: 'Global existing',
    state: 'accepted',
    evidence: [{ sid: 's3', entryId: 'e-d', text: 'Global old' }],
    sourceAt: 1,
  });
  const extractor: Extractor = (input) => {
    assert.ok(input.existing.some((item) => item.id === projectSame.id && item.scope === 'project'));
    assert.ok(input.existing.some((item) => item.id === globalSame.id && item.scope === 'global'));
    return Promise.resolve([
      promote(sessionNote.id, 'project', 'Shared', 'Session shared promoted', ['u1']),
      promote(projectNote.id, 'global', 'Promote me', 'Project promote global', ['u1']),
    ]);
  };
  const controller = new TextMemoryController(h.host, book, clock.now, extractor);
  cleanups.push(() => controller.close());
  const s1 = h.sessions.get('s1')!;

  await extractTurn(controller, clock, s1, s1Messages, 'u1', 'I use Vim everywhere');

  assert.equal(book.list().length, 4);
  const keptSession = book.get(sessionNote.id)!;
  assert.equal(keptSession.scope, 'session');
  assert.equal(keptSession.version, sessionNote.version);
  assert.deepEqual(evidenceOf(keptSession), evidenceOf(sessionNote));
  const keptProjectSame = book.get(projectSame.id)!;
  assert.equal(keptProjectSame.scope, 'project');
  assert.equal(keptProjectSame.version, projectSame.version);
  assert.equal(keptProjectSame.text, 'Project shared already');
  assert.deepEqual(evidenceOf(keptProjectSame), evidenceOf(projectSame));
  const keptProject = book.get(projectNote.id)!;
  assert.equal(keptProject.scope, 'project');
  assert.equal(keptProject.version, projectNote.version);
  assert.deepEqual(evidenceOf(keptProject), evidenceOf(projectNote));
  const keptGlobal = book.get(globalSame.id)!;
  assert.equal(keptGlobal.scope, 'global');
  assert.equal(keptGlobal.version, globalSame.version);
  assert.equal(keptGlobal.text, 'Global existing');
  assert.deepEqual(evidenceOf(keptGlobal), evidenceOf(globalSame));
});
