import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rememberTool, TextMemoryController } from '../src/pi/text-memory-controller';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import type { PiHost } from '../src/pi/host';
import type { NoteAction } from '../src/pi/text-memory-types';

function hostStub(root: string): PiHost {
  return {
    root,
    workerPath: '',
    config: {
      model: () => ({ model: 'test-model', baseUrl: 'http://localhost', apiKey: 'test-key' }),
    },
    catalog: { sessions: new Map() },
    extension: {},
  } as unknown as PiHost;
}

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'text-memory-controller-'));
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
  const db = new DatabaseSync(join(dir, 'memory.db'));
  const book = new TextMemoryBook(db, dir);
  cleanups.push(() => db.close());
  return { dir, db, book, host: hostStub(dir), cleanups };
}

test('native list and edit only operate on accepted notes and reject save and stale versions', async (t) => {
  const { host, book, cleanups } = setup(t);
  const controller = new TextMemoryController(host, book, () => Date.now());
  cleanups.push(() => controller.close());
  const accepted = book.apply({
    scope: 'global',
    scopeId: '*',
    topic: 'Editor',
    kind: 'preference',
    text: 'User likes Vim',
    state: 'accepted',
    evidence: [],
  });
  const pending = book.apply({
    scope: 'session',
    scopeId: 's1',
    topic: 'Draft',
    kind: 'fact',
    text: 'Draft note',
    state: 'pending',
    evidence: [],
  });

  const listed = await controller.act({ op: 'list' });
  assert.deepEqual(
    listed.notes.map((item) => item.id),
    [accepted.id],
  );

  await assert.rejects(
    controller.act({
      op: 'save',
      topic: 'X',
      text: 'Y',
      scope: 'global',
      kind: 'fact',
      state: 'accepted',
    } as unknown as NoteAction),
    /仅支持查看、编辑和忘记已有记忆/,
  );
  await assert.rejects(
    controller.act({ op: 'edit', id: accepted.id, version: accepted.version, text: '   ' }),
    /记忆内容不能为空/,
  );
  await assert.rejects(
    controller.act({
      op: 'edit',
      id: accepted.id,
      version: accepted.version,
      text: 'password: hunter2secret',
    }),
    /请不要把凭据保存为记忆/,
  );
  await assert.rejects(
    controller.act({ op: 'edit', id: pending.id, version: pending.version, text: 'Updated draft' }),
    /记忆不存在/,
  );
  await assert.rejects(
    controller.act({ op: 'edit', id: 'missing-note', version: 1, text: 'Updated' }),
    /记忆不存在/,
  );

  const unchanged = await controller.act({
    op: 'edit',
    id: accepted.id,
    version: accepted.version,
    text: '  User likes Vim  ',
  });
  const unchangedNote = unchanged.notes.find((item) => item.id === accepted.id)!;
  assert.equal(unchangedNote.version, accepted.version);
  assert.equal(unchangedNote.text, 'User likes Vim');

  const edited = await controller.act({
    op: 'edit',
    id: accepted.id,
    version: accepted.version,
    text: 'User likes Emacs',
  });
  const editedNote = edited.notes.find((item) => item.id === accepted.id)!;
  assert.equal(editedNote.version, accepted.version + 1);
  assert.equal(editedNote.text, 'User likes Emacs');
  assert.equal(editedNote.state, 'accepted');
  assert.equal(
    edited.notes.some((item) => item.id === pending.id),
    false,
  );

  await assert.rejects(
    controller.act({
      op: 'edit',
      id: accepted.id,
      version: accepted.version,
      text: 'Stale overwrite',
    }),
    /记忆已有更新，请重新打开设置后编辑。/,
  );
  assert.equal(book.get(accepted.id)!.text, 'User likes Emacs');

  controller.close();
  await assert.rejects(controller.act({ op: 'list' }), /记忆服务已关闭/);
});

test('an enabled legacy preference summary is imported as accepted memory without pending drafts', async (t) => {
  const { dir, host, book, cleanups } = setup(t);
  mkdirSync(join(dir, 'pi-settings'), { recursive: true });
  writeFileSync(
    join(dir, 'pi-settings', 'preferences.json'),
    JSON.stringify({
      memory: {
        enabled: true,
        summary: '  Prefers concise answers  ',
        pending: 'Unfinished draft',
      },
    }),
  );
  const controller = new TextMemoryController(host, book, () => Date.now());
  cleanups.push(() => controller.close());

  const listed = await controller.act({ op: 'list' });
  assert.equal(listed.notes.length, 1);
  const summary = listed.notes[0]!;
  assert.equal(summary.id, 'forest_summary_v1');
  assert.equal(summary.topic, '个人偏好');
  assert.equal(summary.text, 'Prefers concise answers');
  assert.equal(summary.scope, 'global');
  assert.equal(summary.scopeId, '*');
  assert.equal(summary.kind, 'preference');
  assert.equal(summary.state, 'accepted');
  assert.deepEqual(summary.evidence, []);

  const edited = await controller.act({
    op: 'edit',
    id: summary.id,
    version: summary.version,
    text: 'Prefers detailed answers',
  });
  assert.equal(edited.notes.find((item) => item.id === summary.id)!.text, 'Prefers detailed answers');

  const reopened = new TextMemoryController(host, book, () => Date.now());
  cleanups.push(() => reopened.close());
  const again = await reopened.act({ op: 'list' });
  assert.equal(again.notes.find((item) => item.id === summary.id)!.text, 'Prefers detailed answers');
});

test('remember exposes a no-argument tool contract', () => {
  assert.equal(rememberTool.name, 'remember');
  assert.deepEqual(rememberTool.schema, {
    type: 'object',
    properties: {},
    additionalProperties: false,
  });
  assert.match(String(rememberTool.description), /No arguments/);
  assert.match(String(rememberTool.description), /Never claim the write has already completed/);
});
