import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import type { NotePatch } from '../src/pi/text-memory-types';

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-open-commitments-'));
  const db = new DatabaseSync(join(dir, 'memory.sqlite'));
  const book = new TextMemoryBook(db, dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, book };
}

function patch(overrides: Partial<NotePatch> = {}): NotePatch {
  return {
    scope: 'global',
    scopeId: '*',
    topic: '回电话',
    kind: 'commitment',
    text: '我周三前给王经理回电话',
    state: 'accepted',
    evidence: [],
    ...overrides,
  };
}

function setUpdated(db: DatabaseSync, id: string, updatedAt: number) {
  db.prepare('UPDATE text_memory_notes SET updated_at=? WHERE id=?').run(updatedAt, id);
}

test('followUps 仅返回可见作用域内已确认的承诺与待回复', (t) => {
  const { db, book } = setup(t);
  const now = Date.now();
  const global = book.apply(patch({ topic: '全局承诺', text: '周五前提交总结' }));
  const project = book.apply(
    patch({ scope: 'project', scopeId: '/ws/a', topic: '项目待回复', kind: 'waiting', text: '等产品回复排期' }),
  );
  const session = book.apply(
    patch({ scope: 'session', scopeId: 's1', topic: '会话承诺', text: '今晚整理会议纪要' }),
  );
  book.apply(patch({ state: 'pending', topic: '待确认', text: '未确认的承诺' }));
  book.apply(
    patch({ scope: 'project', scopeId: '/ws/b', topic: '跨工作区', text: '别的工作区的承诺' }),
  );
  book.apply(patch({ scope: 'session', scopeId: 's2', topic: '他人会话', text: '别的会话的承诺' }));
  book.apply(patch({ kind: 'fact', topic: '事实', text: '这不是承诺' }));
  const removed = book.apply(patch({ topic: '已忘记', text: '被删除的承诺' }));
  book.remove(removed.id, removed.version);
  book.apply(patch({ scope: 'session', scopeId: 's3', topic: '会话遗忘', text: '被清掉的承诺' }));
  book.forgetSession('s3');

  const result = book.followUps('s1', '/ws/a', now);
  assert.deepEqual(new Set(result.map((item) => item.topic)), new Set(['全局承诺', '项目待回复', '会话承诺']));
  assert.equal(result.length, 3);
  for (const item of result) {
    assert.deepEqual(Object.keys(item).sort(), ['kind', 'text', 'topic']);
    assert.ok(item.kind === 'commitment' || item.kind === 'waiting');
  }
  assert.equal(result.find((item) => item.topic === '项目待回复')!.kind, 'waiting');
  const ids = [global.id, project.id, session.id];
  assert.equal(ids.length, 3);

  // 按最近更新排序，且无关键词判定：带“已完成”字样的记忆仍原样提示核对。
  setUpdated(db, global.id, 100);
  setUpdated(db, project.id, 300);
  setUpdated(db, session.id, 200);
  assert.deepEqual(
    book.followUps('s1', '/ws/a', now).map((item) => item.topic),
    ['项目待回复', '会话承诺', '全局承诺'],
  );

  assert.deepEqual(book.followUps('s1', '/ws/a', Number.NaN), []);
  assert.deepEqual(book.followUps(null as unknown as string, '/ws/a', now), []);
});

test('followUps 同主题局部优先于广域并去重', (t) => {
  const { db, book } = setup(t);
  const now = Date.now();
  const globalNote = book.apply(
    patch({ topic: '合同 Review', kind: 'waiting', text: '全局版等待合同意见' }),
  );
  const projectNote = book.apply(
    patch({ scope: 'project', scopeId: '/ws/a', topic: ' 合同   review ', kind: 'commitment', text: '项目版跟进合同' }),
  );
  // 即使广域更新，局部同主题仍优先。
  setUpdated(db, globalNote.id, 900);
  setUpdated(db, projectNote.id, 100);
  assert.deepEqual(
    book.followUps('s1', '/ws/a', now).map((item) => [item.topic, item.text, item.kind]),
    [['合同 review', '项目版跟进合同', 'commitment']],
  );

  const sessionNote = book.apply(
    patch({ scope: 'session', scopeId: 's1', topic: '周报', text: '会话版周报' }),
  );
  const projectWeekly = book.apply(
    patch({ scope: 'project', scopeId: '/ws/a', topic: '周报', text: '项目版周报' }),
  );
  setUpdated(db, projectWeekly.id, 800);
  setUpdated(db, sessionNote.id, 10);
  const overridden = book.followUps('s1', '/ws/a', now).find((item) => item.topic === '周报');
  assert.equal(overridden?.text, '会话版周报');
  assert.equal(book.followUps('s2', '/ws/a', now).find((item) => item.topic === '周报')?.text, '项目版周报');

  // 不同主题但重复正文只保留最近更新的一条。
  book.apply(patch({ scope: 'project', scopeId: '/ws/a', topic: '重复甲', text: '同一件事' }));
  book.apply(patch({ scope: 'project', scopeId: '/ws/a', topic: '重复乙', text: ' 同一件事 ' }));
  const deduped = book.followUps('s1', '/ws/a', now).filter((item) => item.text === '同一件事');
  assert.equal(deduped.length, 1);
});

test('followUps 最多五条且严格控长', (t) => {
  const { db, book } = setup(t);
  const now = Date.now();
  const longTopic = '合同核对事项'.repeat(30);
  const longText = '我答应在周五前确认合同条款并回复对方。'.repeat(200);
  const created = Array.from({ length: 7 }, (_, index) =>
    book.apply(
      patch({
        scope: 'project',
        scopeId: '/ws/a',
        topic: index === 0 ? '合同核对' : `事项${index}`,
        text: index === 0 ? longText : `跟进事项${index}`,
        kind: index % 2 === 0 ? 'commitment' : 'waiting',
      }),
    ),
  );
  db.prepare('UPDATE text_memory_notes SET topic=? WHERE id=?').run(longTopic, created[0].id);
  created.forEach((note, index) => setUpdated(db, note.id, 1000 - index));

  const result = book.followUps('s1', '/ws/a', now);
  assert.equal(result.length, 5);
  assert.equal(result[0].topic.length, 120);
  assert.ok(result[0].topic.endsWith('…'));
  assert.equal(result[0].text.length, 200);
  assert.ok(result[0].text.endsWith('…'));
  assert.equal(result[0].text.replace(/\s+/g, ' ').includes('\n'), false);
  assert.ok(JSON.stringify(result).length <= 2000);
  // 未截断的普通内容保持原文，不被改写成任务。
  assert.equal(result[1].text, '跟进事项1');
  assert.equal(result[1].kind, 'waiting');
});

test('followUps 原样保留未确认完成的承诺，不增加任务包装', (t) => {
  const { book } = setup(t);
  const now = Date.now();
  book.apply(
    patch({
      topic: '回电话',
      kind: 'commitment',
      text: '已完成：周三前给王经理回电话',
    }),
  );
  assert.deepEqual(book.followUps('s1', '/ws/a', now), [
    { topic: '回电话', text: '已完成：周三前给王经理回电话', kind: 'commitment' },
  ]);
});
