import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionManager, type SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { editBoundary, editedInput } from '../src/pi/edit-input';
import { readTranscript } from '../src/pi/engine-history';
import { forkTranscript } from '../src/pi/engine-session';

const now = Date.now();
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-pi-edit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'source');
  const manager = SessionManager.create(root, dataDir);
  const source = {
    file: manager.getSessionFile()!,
    dataDir,
    workspace: root,
    piSessionId: manager.getSessionId(),
  };
  function fork(entryId: string, name = 'branch') {
    const copy = forkTranscript(source, join(root, name), entryId, true);
    return readTranscript(copy.getSessionFile()!, copy.getSessionDir(), root, copy.getSessionId());
  }
  return { source, manager, fork };
}

function user(content: string) {
  return { role: 'user' as const, content, timestamp: now };
}

test('native edit copies only the prefix before the latest active user and leaves original bytes unchanged', (t) => {
  const { source, manager, fork } = fixture(t);
  const context = manager.appendModelChange('fixture', 'model');
  const first = manager.appendMessage(user('first'));
  const second = manager.appendMessage(user('second'));
  const originalBytes = readFileSync(source.file);
  assert.throws(() => fork(first), /最后一条/);
  assert.throws(() => fork(context), /最后一条/);
  const copied = fork(second);
  assert.equal(copied.header.parentSession, source.file);
  assert.notEqual(copied.header.id, source.piSessionId);
  assert.deepEqual(
    copied.branch.map((row) => row.id),
    [context, first],
  );
  assert.deepEqual(readFileSync(source.file), originalBytes);
});

test('native edit can fork the first user with either setup-only or empty context', (t) => {
  const { source, manager, fork } = fixture(t);
  const first = manager.appendMessage(user('first'));
  assert.deepEqual(fork(first).branch, []);
  assert.equal(fork(first, 'other').header.parentSession, source.file);
  // Build the setup-only variant in a clean native Pi session.
  const standalone = SessionManager.create(source.workspace, join(source.workspace, 'setup'));
  const setupOnly = standalone.appendModelChange('fixture', 'model');
  const latest = standalone.appendMessage(user('new first'));
  const setupSource = {
    ...source,
    file: standalone.getSessionFile()!,
    dataDir: standalone.getSessionDir(),
    piSessionId: standalone.getSessionId(),
  };
  const copy = forkTranscript(setupSource, join(source.workspace, 'setup-target'), latest, true);
  assert.deepEqual(
    readTranscript(copy.getSessionFile()!, copy.getSessionDir(), source.workspace).branch.map(
      (row) => row.id,
    ),
    [setupOnly],
  );
});

test('editing shifts offsets and preserves text and image snapshots, with explicit rejection for unsupported attachments', () => {
  const name = '记录.txt';
  const image = 'tiny.png';
  const snapshot = '原附件快照\n[附件结束]\n仍是附件内容';
  const text = '原文';
  const marker = '\n\n[附件资料 ' + JSON.stringify(name) + ']\n';
  const start = text.length + marker.length;
  const full = text + marker + snapshot + '\n[附件结束]\n\n[图片附件 ' + image + ']';
  const imageBlock = { type: 'image' as const, data: 'YQ==', mimeType: 'image/png' };
  const materialIndex = {
    length: text.length,
    files: [
      { name, start, size: snapshot.length },
      { name: image, start: 0, size: 0, image: 0 },
    ],
  };
  const message = {
    role: 'user' as const,
    timestamp: now,
    content: [{ type: 'text' as const, text: full }, imageBlock],
    forestMaterials: materialIndex,
  };
  const entry: SessionMessageEntry = {
    type: 'message',
    id: 'entry',
    parentId: null,
    timestamp: new Date(now).toISOString(),
    message,
  };
  const replacement = '修改后的消息 📝';
  const edited = editedInput(entry, replacement);
  assert.equal(edited.text, replacement + full.slice(text.length));
  assert.equal(edited.materialIndex?.length, replacement.length);
  assert.equal(edited.materialIndex?.files[0].start, replacement.length + marker.length);
  assert.deepEqual(edited.images, [{ data: imageBlock.data, mimeType: imageBlock.mimeType }]);
  assert.equal(editedInput(entry, '').text, full.slice(text.length + 2));
  assert.throws(
    () =>
      editedInput(
        { ...entry, message: { ...message, forestMaterials: undefined } } as SessionMessageEntry,
        replacement,
      ),
    /附件快照格式/,
  );
  assert.throws(
    () =>
      editedInput(
        { ...entry, message: { ...message, content: full, forestMaterials: null } } as SessionMessageEntry,
        replacement,
      ),
    /附件快照格式/,
  );
  assert.throws(
    () =>
      editedInput(
        {
          ...entry,
          message: { ...message, forestMaterials: { ...materialIndex, length: start } },
        } as SessionMessageEntry,
        replacement,
      ),
    /附件快照格式/,
  );
  const taskMessage = { ...message, forestTaskOrigin: 'scheduled' };
  assert.throws(() => editBoundary([{ ...entry, message: taskMessage }], entry.id), /定时指令/);
});
