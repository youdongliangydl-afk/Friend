import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { assertProfileUpdate, protectedProfile } from '../src/pi/companion-profile-privacy';
import { TextMemoryBook } from '../src/pi/text-memory-book';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-profile-privacy-'));
  const db = new DatabaseSync(join(root, 'state.sqlite'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const book = new TextMemoryBook(db, root);
  const prefs = new CompanionPolicy(db).get('synthetic-owner');
  return { book, prefs };
}

test('forbidden content clears only matching profile and focus values', (t) => {
  const { book, prefs } = setup(t);
  book.forbid('羽毛球');
  const profile = {
    ...prefs,
    name: '小陈',
    role: '线路规划',
    recentGoal: '准备羽毛球比赛',
    focus: ['羽毛球训练', '学习制图'],
    exclude: ['羽毛球'],
  };
  assert.deepEqual(protectedProfile(profile, book), { recentGoal: '', focus: ['学习制图'] });
  assert.deepEqual(profile.focus, ['羽毛球训练', '学习制图']);
  assert.throws(() => assertProfileUpdate({ focus: ['学习制图', '羽毛球赛事'] }, book), /以后不记/);
  assert.throws(() => assertProfileUpdate({ recentGoal: '准备羽毛球比赛' }, book), /以后不记/);
  assert.doesNotThrow(() => assertProfileUpdate({ exclude: ['羽毛球'], focus: ['学习制图'] }, book));
});

test('a forbidden field name removes the value even when the value does not contain that label', (t) => {
  const { book, prefs } = setup(t);
  book.forbid('我的名字');
  const profile = { ...prefs, name: '阿澄', role: '线路规划', recentGoal: '更新线路表' };
  assert.equal(book.blocked(profile.name), false);
  assert.deepEqual(protectedProfile(profile, book), { name: '' });
  assert.throws(() => assertProfileUpdate({ name: '方圆' }, book), /以后不记/);
  assert.doesNotThrow(() => assertProfileUpdate({ name: '', role: '线路规划' }, book));
});

test('a qualifier can forbid one value without forbidding the whole profile field', (t) => {
  const { book, prefs } = setup(t);
  book.forbid('我的昵称柚子同学');
  assert.deepEqual(protectedProfile({ ...prefs, name: '柚子同学' }, book), { name: '' });
  assert.deepEqual(protectedProfile({ ...prefs, name: '阿澄' }, book), {});
  assert.throws(() => assertProfileUpdate({ name: '柚子同学' }, book), /以后不记/);
  assert.doesNotThrow(() => assertProfileUpdate({ name: '阿澄' }, book));
});

test('a possessive in an unrelated rule does not clear other fields', (t) => {
  const { book, prefs } = setup(t);
  book.forbid('我的习惯');
  assert.deepEqual(protectedProfile({ ...prefs, name: '阿澄', role: '线路规划', focus: ['学习制图'] }, book), {});
});

test('a whole-profile rule clears saved profile and focus fields while allowing control changes', (t) => {
  const { book, prefs } = setup(t);
  book.forbid('个人资料');
  const profile = {
    ...prefs, name: '小陈', role: '线路规划', recentGoal: '更新线路表', focus: ['学习制图'], exclude: ['促销'],
  };
  const cleared = protectedProfile(profile, book);
  assert.deepEqual(cleared, { name: '', role: '', recentGoal: '', focus: [] });
  assert.doesNotThrow(() => assertProfileUpdate({ ...cleared, proactive: false, exclude: ['促销'] }, book));
  assert.throws(() => assertProfileUpdate({ role: '新岗位' }, book), /以后不记/);
  const active = book.forbiddenRules()[0];
  book.allow(active.id);
  assert.deepEqual(protectedProfile({ ...profile, ...cleared }, book), {});
  assert.doesNotThrow(() => assertProfileUpdate({ role: '新岗位' }, book));
});
