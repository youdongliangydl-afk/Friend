import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { textMetrics } from '../src/pi/delivery';
import type { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import {
  personalConversation, PersonalDeliveryStore, type PersonalDeliveryBody, type PersonalDeliveryItem,
} from '../src/pi/personal-delivery';
import { storedDeliveryBody, workBodyCandidate } from '../src/pi/personal-delivery-body';
import type { PiSchedule } from '../src/pi/schedule';
import type { Message, Session } from '../src/pi/shared';

const fullText = ['  第一节 🎧', '第三段内容'.repeat(810), '第二节', '第三节', '保留末尾空格  '].join('\r\n') + '\r\n';
const explanation = '已核对第一节和第三节。';

// A consumed command and a settled Work transcript, without starting Pi or invoking a model.
function fixture(t: TestContext, options: { file?: boolean; replyOnly?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-body-')));
  const workspace = join(root, 'project');
  const profile = join(root, 'profile');
  mkdirSync(workspace);
  const { dev, ino } = statSync(workspace);
  let catalog = new PiCatalog(profile);
  const owner: Session = {
    id: 'owner', kind: 'assistant', title: '助理', workspace, model: 'fixture', status: 'idle',
    created: 1, updated: 1, permission: 'ask', pinned: false, archived: false,
  };
  const worker: Session = { ...owner, id: 'worker', kind: 'task', taskId: 'task' };
  catalog.save(owner);
  catalog.save(worker);
  const input: Message = { role: 'user', id: 'input', entryId: 'input', taskOrigin: 'assistant', text: '核对章节', at: 4 };
  const answer: Message = { role: 'assistant', id: 'final', entryId: 'final', finalAnswer: true, text: fullText, at: 8 };
  const messages: Message[] = [
    input,
    { role: 'assistant', id: 'plan', entryId: 'plan', text: '过程记录', at: 5 },
    { role: 'tool', id: 'read', entryId: 'read', tool: 'read', text: '原资料', at: 6 },
    answer,
  ];
  const task: Assignment = {
    id: 'task', matterId: 'matter', sessionId: worker.id, delegationId: 'request', current: 'run',
    projectParticipation: { ownerId: owner.id, token: 'scope', directory: { dev, ino } },
    topic: '音频', title: '章节', goal: '核对章节', workspace, personalDelivery: true, replyOnly: options.replyOnly,
    summary: '', status: 'review', authority: 1, revisions: 0, created: 1, updated: 9, takeover: false,
    files: [], settledEvidence: JSON.stringify(['run', 'idle', answer.id, false]),
    runs: [{ id: 'run', at: 3, status: 'review', sessionId: worker.id, delegationId: 'request', summary: '' }],
  };
  if (options.file) {
    const path = '章节.md';
    const after = '已保存章节\n';
    writeFileSync(join(workspace, path), after);
    messages.splice(-1, 0, { role: 'tool', id: 'write', entryId: 'write', at: 7, tool: 'write',
      applied: true, file: path, after, text: '已写入' });
    task.files.push({ sessionId: worker.id, runId: task.current, at: 7, version: 'write', path, snapshotAvailable: true,
      ...textMetrics(after) });
  }
  catalog.admit(worker, { id: 'command', text: input.text, attachments: [], status: 'queued', mode: 'followUp' });
  assert.ok(catalog.mark('command', worker.id, 'consumed', input.id));
  catalog.db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
  catalog.db.prepare('INSERT INTO assignments VALUES(?,?)').run(task.id, JSON.stringify(task));
  const signal = new AbortController().signal;
  let permitted = true;
  let published = 0;
  const open = () => {
    const host = {
      root: profile, catalog, config: { desktop: () => ({ assistantEnabled: true }) },
      currentRequestId: () => undefined, currentInput: () => undefined, pending: () => [], changed() {},
      view: () => ({ session: worker, messages, pending: [], tools: [] }),
      updatePersonalLastReply: () => { published++; },
      send: () => assert.fail('Review and history must not run a second task'),
    } as unknown as PiHost;
    const manager = new Manager(host, { describe: () => undefined } as unknown as PiSchedule);
    manager.setProjectAccess({ candidates: () => [workspace], permitted: (id, path) =>
      permitted && id === owner.id && workspace === path });
    return manager;
  };
  let manager = open();
  const close = () => { manager.close(); catalog.close(); };
  t.after(() => { close(); rmSync(root, { recursive: true, force: true }); });
  return {
    owner, task, messages, input, answer,
    get db() { return catalog.db; },
    get published() { return published; },
    restart() { close(); catalog = new PiCatalog(profile); manager = open(); },
    revoke() { permitted = false; },
    inspect: async () => {
      const result = await manager.call(owner, 'task_inspect', { taskId: task.id }, signal);
      assert.ok('messages' in result && 'deliveryBody' in result);
      return result as {
        deliveryBody: PersonalDeliveryBody & { includeByDefault: boolean };
        messages: { text: string; previewTruncated: boolean }[];
      };
    },
    review: (bodyVersion?: string, verdict = 'done') => manager.call(owner, 'task_review', {
      taskId: task.id, runId: task.current, summary: explanation, bodyVersion, verdict,
    }, signal),
    publish: () => manager.reconcileDeliveries(),
    reports: () => manager.personalFeedback(owner)!.reports,
    copy: (report: string, version: string, requestedOwner = owner.id) =>
      manager.deliveryBody(requestedOwner, report, task.id, version),
  };
}

test('Work delivers all five lines unchanged beside a shorter Personal explanation, including after restart', async t => {
  const f = fixture(t, { replyOnly: true });
  const inspected = await f.inspect();
  assert.equal(inspected.messages.at(-1)?.previewTruncated, true);
  assert.equal(inspected.deliveryBody?.includeByDefault, true);
  assert.equal(inspected.deliveryBody?.text, fullText);
  await f.review();
  f.restart(); // persisted verdict, no report yet
  f.publish();
  f.publish();
  const [report] = f.reports();
  assert.equal(f.reports().length, 1);
  assert.equal(f.published, 1);
  const item = report.items[0];
  assert.equal(item.summary, explanation);
  assert.equal(item.body?.messageId, f.answer.id);
  assert.equal(item.body?.inputId, f.input.id);
  assert.equal(item.body?.runId, item.runId);
  assert.equal(item.body?.sessionId, item.sessionId);
  assert.equal(item.body?.lines, 5);
  assert.equal(item.body?.characters, textMetrics(fullText).characters);
  assert.equal(item.body?.sha256, createHash('sha256').update(fullText).digest('hex'));
  const version = inspected.deliveryBody.version;
  assert.equal(item.body?.version, version);
  const [row] = personalConversation([], { quietRequests: new Set(), reports: [report] }).messages;
  assert.ok(row.text.includes(explanation));
  assert.ok(!row.text.includes('第一节 🎧'));
  assert.equal(row.personalDelivery!.items[0].body?.text, fullText);

  f.answer.text = '后来的答案';
  const assignment = JSON.parse(String(f.db.prepare('SELECT data FROM assignments').get()!.data)) as Assignment;
  assignment.current = 'later-run';
  assignment.delegationId = 'later-request';
  assignment.runs.unshift({ ...assignment.runs[0], id: 'later-run', delegationId: 'later-request', at: 10 });
  assignment.personalReview = undefined;
  f.db.prepare('UPDATE assignments SET data=?').run(JSON.stringify(assignment));
  f.restart();
  assert.equal(f.copy(report.id, version)?.text, fullText);
  assert.equal(f.copy('different-report', version), undefined);
  assert.equal(f.copy(report.id, version + '0'), undefined);
  assert.equal(f.copy(report.id, version, 'worker'), undefined);
  f.revoke();
  assert.equal(f.copy(report.id, version), undefined);
  assert.deepEqual(f.reports(), []);
  assert.equal(f.published, 1);
});

test('ordinary text output binds automatically, but a changed or unrecognized version is not accepted', async t => {
  const f = fixture(t);
  const candidate = (await f.inspect()).deliveryBody;
  assert.equal(candidate.includeByDefault, true);
  await assert.rejects(f.review('made-up-version'), /正文版本/);
  f.answer.text = '更正后的五行\n2\n3\n4\n5';
  await assert.rejects(f.review(candidate.version), /证据已变化/);
  const corrected = (await f.inspect()).deliveryBody;
  assert.notEqual(corrected.version, candidate.version);
  await assert.rejects(f.review(candidate.version), /正文版本/);
  await f.review();
  f.publish();
  assert.equal(f.reports()[0].items[0].body?.text, f.answer.text);
});

test('mixed delivery requires explicit selection of the same verified text and file revision', async t => {
  for (const selected of [false, true]) {
    const f = fixture(t, { file: true });
    const candidate = (await f.inspect()).deliveryBody;
    assert.equal(candidate.includeByDefault, false);
    await f.review(selected ? candidate.version : undefined);
    f.publish();
    const [item] = f.reports()[0].items;
    assert.equal(item.files[0].version, 'write');
    assert.equal(item.body?.text, selected ? fullText : undefined);
    if (selected) {
      const swapped = { ...item, files: [{ ...item.files[0], version: 'unrelated' }] };
      assert.equal(storedDeliveryBody(f.owner.id, f.task.delegationId, swapped), undefined);
    }
  }
});

test('rejection, or a file changed after review but before publication, never delivers a draft as accepted', async t => {
  for (const changed of [false, true]) {
    const f = fixture(t, { file: changed });
    const candidate = (await f.inspect()).deliveryBody;
    if (changed) {
      await f.review(candidate.version);
      writeFileSync(join(f.task.workspace, '章节.md'), '别人的修改');
    } else {
      await assert.rejects(f.review(candidate.version, 'failed'), /正文版本/);
      await f.review(undefined, 'failed');
    }
    f.publish();
    const [item] = f.reports()[0].items;
    assert.equal(item.status, 'failed');
    assert.equal(item.body, undefined);
  }
});

test('no earlier draft, unrelated run, tool result, child notification or unconsumed input may supply the body', t => {
  const f = fixture(t);
  const candidate = (answer: Partial<Message>, task: Partial<Assignment> = {}) => {
    const messages = [...f.messages.slice(0, -1), { ...f.answer, ...answer }];
    return workBodyCandidate(f.db, f.owner.id, { ...f.task, ...task }, messages, messages, []);
  };
  assert.ok(candidate({}));
  for (const change of [
    { error: true }, { lengthTruncated: true }, { running: true }, { priorWorkspace: true },
    { finalAnswer: undefined }, { backgroundStart: 2 }, { text: ' \n' }, { role: 'tool' as const }, { entryId: undefined },
  ] satisfies Partial<Message>[]) assert.equal(candidate(change), undefined);
  assert.equal(candidate({}, { delegationId: 'other' }), undefined);
  assert.equal(candidate({}, { startEntry: 'missing' }), undefined);
  assert.equal(candidate({}, { settledEvidence: undefined }), undefined);
  f.messages.push({ id: 'late', role: 'tool', tool: 'read', text: '不应回退到之前的答复', at: 9 });
  assert.equal(workBodyCandidate(f.db, f.owner.id, f.task, f.messages, f.messages, []), undefined);
  f.messages.pop();
  f.db.prepare('DELETE FROM pi_input_receipts WHERE sid=?').run(f.task.sessionId);
  assert.equal(candidate({}), undefined);
});

test('legacy reports stay summary-only and altered or transplanted snapshots lose only the invalid body', async t => {
  const f = fixture(t);
  await f.inspect();
  await f.review();
  f.publish();
  const [report] = f.reports();
  const item = report.items[0];
  assert.ok(item.body);
  const store = new PersonalDeliveryStore(f.db);
  for (const [key, record] of [
    ['legacy', { ...item, body: undefined }],
    ['other-request', item],
  ] as [string, PersonalDeliveryItem][]) {
    assert.ok(store.publish(f.owner.id, key, 12, [record]));
    assert.equal(store.reports(f.owner.id).at(-1)!.items[0].body, undefined);
  }
  item.body.text = '篡改后的内容';
  f.db.prepare('UPDATE pi_personal_delivery_reports SET data=? WHERE delegation=?').run(JSON.stringify(report), report.delegationId);
  const stored = store.reports(f.owner.id)[0].items[0];
  assert.equal(stored.summary, explanation);
  assert.equal(stored.body, undefined);
});
