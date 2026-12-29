import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import { TextMemoryController, MEMORY_IDLE_MS } from '../src/pi/text-memory-controller';
import type { PiHost } from '../src/pi/host';
import type { Message, Session } from '../src/pi/shared';
import type { NotePatch, NoteProposal } from '../src/pi/text-memory-types';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memory-revisit-'));
  const db = new DatabaseSync(join(root, 'memory.sqlite'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const open = () => new TextMemoryBook(db, root);
  return { open, book: open(), db, root };
}
const note = (topic: string, text: string): NotePatch =>
  ({ scope: 'global', scopeId: '*', state: 'accepted', kind: 'preference', topic, text });
const restricted = [
  '开会请安排在午后', '周会排到 14:30', '例会定在 ９：３０', '晨间开会',
  '下午开个会', '会议定在09:30', '把会放到 9 am', '09:00 - 10:00 meeting', '我希望下午召开周会',
  '早会优先', '请把明天的会放到上午', '傍晚碰头会', '我偏好在午间参加例会',
];

test('blocked topics also match clock notation and common variants across content, evidence and prior records', t => {
  const { book, open } = setup(t);
  const old = book.apply(note('工作习惯', '会议定在09:30'));
  book.forbid('会议时段偏好');
  const next = open();
  assert.equal(next.get(old.id), undefined);
  assert.equal(next.history(old.id).length, 0);
  for (const value of restricted) {
    assert.equal(next.blocked(value), true, value);
    assert.throws(() => next.apply(note('本周工作安排', value)), /以后不记/);
    assert.throws(() => next.apply({ ...note('计划', '新提交'), evidence: [{ sid:'test', entryId:'src', text:value }] }), /以后不记/);
  }
  for (const value of ['上午跑步', '下午会去公园', '今晚会吃饭',  '我每周会在上午锻炼', '会议资料用 PDF', '10:00 早餐', '晚上有机会看展', '会计下午出报表'])
    assert.equal(next.blocked(value), false, value);
});

test('typing a forbidden topic protects former wording, including superseded versions, across release and restore', t => {
  const { book, open } = setup(t);
  const old = book.apply(note('阅读方式', '阅读时先浏览章节提纲'));
  const latest = book.apply({ ...old, text: '先浏览文章的摘要再开始细读' });
  book.forbid('阅读方式');
  const next = open();
  const [rule] = next.forbiddenRules();
  assert.equal(next.blocked(old.text), true);
  assert.equal(next.blocked(latest.text), true);
  assert.equal(next.list().length, 0);
  next.allow(rule.id);
  assert.equal(next.canStore(old), false);
  assert.equal(next.canStore(latest), false);
  assert.equal(next.list().length, 0);
  assert.equal(next.canStore({ ...note('阅读方式', '我习惯浏览章节标题'), sourceAt: next.forbiddenRules()[0].releasedAt! + 1 }), true);
});

test('memory extraction rejects blocked Personal and Work evidence and never feeds sensitive messages into the extractor', async t => {
  const { book, root, db } = setup(t);
  const sessions = new Map(['assistant', 'chat'].map(kind => [kind, { id:kind, kind, status:'idle', workspace:root } as Session]));
  const messages: Message[] = [];
  const host = { root, catalog:{ sessions, queue:()=>[], unresolved:()=>[], eventIds:()=>new Set() },
    view:()=>({messages}), config:{model:()=>({model:'in-process'})} } as unknown as PiHost;
  let time = Date.now(), count = 0;
  const controller = new TextMemoryController(host, book, () => time, async ({turns}) => {
    count++;
    assert.deepEqual(turns.map(v=>v.text),['新问题']);
    const proposal: NoteProposal = { topic:'日程', text:'会议定在09:30', scope:'global', kind:'preference', entryIds:[turns[0].entryId] };
    return [proposal];
  });
  t.after(() => controller.close());
  book.forbid('会议时段偏好');
  for (const session of sessions.values()) {
    for (const text of [...restricted, '密码：synthetic123', '新问题']) {
      const entryId = String(++time);
      messages.push({id:entryId,entryId,text,at:time,role:'user'});
      controller.consumed(session, entryId);
      controller.settled(session);
    }
    time += MEMORY_IDLE_MS + 1;
    assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_turns').get()?.n, 1);
    await controller.drain();
    assert.deepEqual(book.list(), []);
  }
  assert.equal(count, 2);
});

test('opening a database with legacy word hashes rechecks matching notes without restoring them after release', t => {
  const { book, open, db } = setup(t);
  book.forbid('周会安排时间');
  // A pre-normalization persistent rule had no common meeting/time vocabulary.
  db.prepare("UPDATE text_memory_forbidden SET fingerprints=?").run(JSON.stringify([{words:['f'.repeat(32)],minimum:1}]));
  const old = book.apply(note('项目安排', '上午开个会'));
  const other = book.apply(note('会议记录', '手写纪要'));
  const after = open();
  assert.equal(after.forbiddenRules()[0].fingerprints.length, 2);
  assert.equal(after.blocked('下周例会在下午'), true);
  assert.equal(after.get(old.id), undefined);
  assert.equal(after.get(other.id)?.text, '手写纪要');
  after.allow(after.forbiddenRules()[0].id);
  assert.equal(open().canStore(old), false);
});
