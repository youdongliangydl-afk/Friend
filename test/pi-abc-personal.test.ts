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
    workspace: '/ws/app',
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

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-abc-personal-'));
  const db = new DatabaseSync(join(dir, 'memory.db'));
  const book = new TextMemoryBook(db, dir);
  const messages: Message[] = [];
  const sessions = new Map<string, Session>([['s1', session('s1')]]);
  const host = {
    root: dir,
    workerPath: '',
    config: {
      model: () => ({ model: 'test-model', baseUrl: 'http://localhost', apiKey: 'test-key' }),
    },
    catalog: {
      sessions,
      queue: () => [],
      unresolved: () => [],
      eventIds: () => new Set<string>(),
    },
    view: (id: string) => ({
      session: sessions.get(id),
      messages: id === 's1' ? messages : [],
      delta: '',
      pending: [],
      queue: [],
      tools: [],
    }),
  } as unknown as PiHost;
  let current = Date.now() + 86_400_000;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, book, messages, sessions, now: () => current, advance: (ms: number) => (current += ms) };
}

function proposal(
  kind: NoteProposal['kind'],
  scope: NoteProposal['scope'] | undefined,
  topic: string,
  text: string,
  entryId: string,
  extra: Partial<NoteProposal> = {},
): NoteProposal {
  return { topic, kind, text, entryIds: [entryId], scope, ...extra } as NoteProposal;
}

async function extractTurn(
  controller: TextMemoryController,
  advance: (ms: number) => void,
  s: Session,
  messages: Message[],
  entryId: string,
  text: string,
): Promise<void> {
  messages.push(message(entryId, 'user', text, { entryId }));
  controller.consumed(s, entryId);
  controller.settled(s);
  advance(MEMORY_IDLE_MS);
  await controller.drain();
}

test('new personal kinds default to session and only accept real user turns', async (t) => {
  const { host, book, messages, sessions, now, advance } = setup(t);
  const extractor: Extractor = () =>
    Promise.resolve([
      proposal('person', undefined, '王经理', '王经理负责周三的项目评审', 'u1'),
      proposal('commitment', undefined, '回电话', '我周三前给王经理回电话', 'u1'),
      proposal('waiting', 'session', '合同回复', '我等法务回复合同意见', 'u1', { entryIds: ['u1'] }),
      // Assistant output and unknown ids are not real user speech.
      proposal('person', 'session', '助手提到的人', '助手说李工负责发布', 'a1'),
      proposal('waiting', 'session', '未知出处', '等待不存在的消息', 'missing'),
    ]);
  const controller = new TextMemoryController(host, book, now, extractor);
  t.after(() => controller.close());
  const s1 = sessions.get('s1')!;
  messages.push(message('a1', 'assistant', '李工负责发布', { entryId: 'a1' }));

  await extractTurn(
    controller,
    advance,
    s1,
    messages,
    'u1',
    '记一下：我周三前给王经理回电话，等法务回复合同意见',
  );

  const notes = book.list();
  assert.equal(notes.length, 3);
  const byKind = new Map(notes.map((note) => [note.kind, note]));
  assert.equal(byKind.get('person')!.scope, 'session');
  assert.equal(byKind.get('commitment')!.scope, 'session');
  assert.equal(byKind.get('waiting')!.scope, 'session');
  for (const note of notes) {
    assert.equal(note.scopeId, 's1');
    assert.deepEqual(
      note.evidence.map((item) => ({ sid: item.sid, entryId: item.entryId })),
      [{ sid: 's1', entryId: 'u1' }],
    );
  }
});

test('new personal kinds do not extrapolate without an explicit promotion', async (t) => {
  const { host, book, messages, sessions, now, advance } = setup(t);
  const extractor: Extractor = () =>
    Promise.resolve([
      proposal('person', 'project', '李工', '李工负责本项目发布', 'u1'),
      proposal('commitment', 'global', '周报', '我每周五提交周报', 'u1'),
      proposal('waiting', 'project', '评审结论', '等评审结论确认排期', 'u1'),
      // Existing kinds keep their original direct scope rules.
      proposal('fact', 'project', '项目路径', '项目根目录是 /ws/app', 'u1'),
    ]);
  const controller = new TextMemoryController(host, book, now, extractor);
  t.after(() => controller.close());
  const s1 = sessions.get('s1')!;

  await extractTurn(
    controller,
    advance,
    s1,
    messages,
    'u1',
    '李工负责本项目发布，我每周五提交周报，等评审结论确认排期',
  );

  const notes = book.list();
  assert.deepEqual(
    notes.map((note) => [note.kind, note.scope, note.scopeId]),
    [['fact', 'project', '/ws/app']],
  );
});

test('new personal kinds widen only through explicit grounded promotion', async (t) => {
  const { host, book, messages, sessions, now, advance } = setup(t);
  let personId = '';
  const extractor: Extractor = (input) => {
    const entry = input.turns.find((turn) => turn.role === 'user')?.entryId;
    if (entry === 'u1') {
      return Promise.resolve([proposal('person', 'session', '王经理', '王经理负责周三评审', 'u1')]);
    }
    if (entry === 'u2') {
      assert.ok(input.existing.some((item) => item.id === personId && item.scope === 'session'));
      return Promise.resolve([
        proposal('person', 'project', '王经理', '王经理负责本项目的周三评审', 'u2', { promotes: personId }),
        // Skipping a scope layer is rejected.
        proposal('person', 'global', '王经理', '王经理负责所有项目的周三评审', 'u2', { promotes: personId }),
      ]);
    }
    return Promise.resolve([]);
  };
  const controller = new TextMemoryController(host, book, now, extractor);
  t.after(() => controller.close());
  const s1 = sessions.get('s1')!;

  await extractTurn(controller, advance, s1, messages, 'u1', '王经理负责周三评审');
  personId = book.list()[0]!.id;
  const created = book.get(personId)!;
  assert.equal(created.scope, 'session');
  assert.equal(created.kind, 'person');

  await extractTurn(controller, advance, s1, messages, 'u2', '王经理负责本项目的周三评审');
  const promoted = book.get(personId)!;
  assert.equal(promoted.scope, 'project');
  assert.equal(promoted.scopeId, '/ws/app');
  assert.equal(promoted.kind, 'person');
  assert.ok(promoted.version > created.version);
  assert.deepEqual(
    promoted.evidence.map((item) => item.entryId),
    ['u1', 'u2'],
  );
  assert.equal(book.list().length, 1);
});
