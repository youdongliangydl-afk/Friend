import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import { desktopPatch, desktopPrefs, exportAppearance } from '../src/pi/preferences';
import { reactionChoices, quickReactions, matchesReaction } from '../src/pi/reactions';
import type { Settings } from '../src/pi/shared';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-review-'));
  const profile = {
    id: 'choice',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'local-test',
    active: true,
    locked: false,
  };
  const settings: Settings = {
    profiles: [profile],
    desktop: { advisorProfileId: profile.id },
    permission: 'ask',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: true,
  };
  const host = new PiHost(
    root,
    '',
    {
      get: () => settings,
      web: () => ({ provider: 'duckduckgo' }),
      model: () => ({ ...profile, apiKey: 'local-dummy' }),
    },
    () => {},
  );
  t.after(async () => {
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  return { host, settings, profile };
}

test('advisor and compression preferences are opt-in model bindings outside of exported appearance', () => {
  const defaults = desktopPrefs();
  assert.equal(defaults.advisorEnabled, true);
  assert.equal(defaults.advisorMode, 'demand');
  assert.equal(defaults.advisorTimeoutSeconds, 300);
  assert.equal(defaults.advisorProfileId, '');
  assert.ok(!('compressionProfileId' in defaults));
  assert.doesNotMatch(
    exportAppearance({ ...defaults, advisorProfileId: 'choice' }),
    /choice|advisor|compression|demo/,
  );
  for (const patch of [
    { advisorEnabled: 1 },
    { advisorMode: 'reply' },
    { advisorSteps: 0 },
    { advisorSteps: 101 },
    { advisorSeconds: 9 },
    { advisorSeconds: 3601 },
    { advisorTimeoutSeconds: 4 },
    { advisorTimeoutSeconds: 3601 },
    { advisorSteps: NaN },
    { advisorSteps: 1.25 },
    { advisorProfileId: '\u0000draft' },
  ])
    assert.throws(() => desktopPatch(patch));
  for (const patch of [
    { advisorSteps: 1, advisorSeconds: 10, advisorTimeoutSeconds: 5 },
    { advisorProfileId: 'environment' },
    { advisorEnabled: false },
  ]) {
    assert.deepEqual(desktopPatch(patch), patch);
  }
});

test('the default advisor only applies to independent new chats; child, managed, archived and busy sessions reject switching', async (t) => {
  const { host, settings, profile } = fixture(t);
  const collaboration = new Collaboration(host);
  t.after(() => collaboration.close());
  host.extension.isDelegatedChild = (s) => collaboration.childIds().has(s.id);
  const ordinary = host.create(),
    child = host.create({ parentId: ordinary.id }),
    task = host.create({ kind: 'task' }),
    assistant = host.create({ kind: 'assistant' });
  host.catalog.db.prepare("INSERT INTO pi_delegations(child,owner,status) VALUES(?,?,'idle')").run(child.id, ordinary.id);
  const advisorDisabled = { message: '当前会话未启用顾问。' };
  const advisorUnavailable = { message: '顾问模型暂不可用，请在模型设置中检查配置或重新测试。' };
  assert.equal(ordinary.advisorProfileId, profile.id);
  for (const s of [child, task, assistant]) {
    assert.equal(s.advisorProfileId, undefined);
    await assert.rejects(host.setAdvisor(s.id, profile.id), advisorDisabled);
  }
  assert.equal(host.view(child.id).session.isChild, true);
  assert.equal(host.view(ordinary.id).session.isChild, undefined);
  await host.setAdvisor(ordinary.id, '');
  await assert.rejects(host.setAdvisor(ordinary.id, 'unknown'), advisorUnavailable);
  Object.assign(profile, { unlocking: true });
  await assert.rejects(host.setAdvisor(ordinary.id, profile.id), { message: '顾问模型正在恢复，请稍后再试。' });
  Object.assign(profile, { unlocking: false });
  profile.locked = true;
  await assert.rejects(host.setAdvisor(ordinary.id, profile.id), advisorUnavailable);
  profile.locked = false;
  ordinary.archived = true;
  await assert.rejects(host.setAdvisor(ordinary.id, profile.id), advisorDisabled);
  ordinary.archived = false;
  ordinary.status = 'waiting';
  await assert.rejects(host.setAdvisor(ordinary.id, profile.id), { message: '请等当前操作结束后再切换顾问。' });
  ordinary.status = 'idle';
  await host.setAdvisor(ordinary.id, profile.id);
  settings.desktop!.advisorEnabled = false;
  assert.equal(host.create().advisorProfileId, undefined);
  assert.equal(host.view(ordinary.id).session.advisorProfileId, profile.id);
  await assert.rejects(host.setAdvisor(ordinary.id, ''), advisorDisabled);
});

test('desktop annotations are scoped by Pi session and entry and are erased with the owner', async (t) => {
  const { host } = fixture(t);
  const a = host.create({ kind: 'assistant' }),
    b = host.create({ kind: 'chat' });
  assert.equal(new Set(reactionChoices).size, reactionChoices.length);
  assert.ok(quickReactions.every((emoji) => reactionChoices.includes(emoji)));
  assert.ok(matchesReaction('🚀', '火箭'));
  assert.throws(() => host.react(a.id, 'wrong', '✅'));
  assert.throws(() => host.react(a.id, 'wrong', 'not-an-emoji'));
  assert.throws(() => host.react(b.id, 'wrong', '❤️'));
  host.catalog.annotate(a.id, 'shared-id', 'reaction', ['❤️']);
  host.catalog.annotate(b.id, 'shared-id', 'review', [
    { status: 'clear', mode: 'steps', text: '未发现问题', at: 500, model: 'review' },
  ]);
  assert.deepEqual(host.catalog.annotations(a.id).reactions['shared-id'], ['❤️']);
  assert.equal(host.catalog.annotations(a.id).reviews['shared-id'], undefined);
  assert.equal(host.catalog.annotations(b.id).reactions['shared-id'], undefined);
  await host.forget(a.id);
  assert.equal(host.catalog.annotations(a.id).reactions['shared-id'], undefined);
  assert.equal(host.catalog.annotations(b.id).reviews['shared-id'][0].status, 'clear');
});

test('model availability guidance blocks work while restoring and preserves old stored reasons', async t => {
  const { host, profile } = fixture(t);
  const chat = host.create();
  let lookups = 0;
  host.config.model = () => { lookups++; throw Error('must not contact a pending model'); };
  Object.assign(profile, { unlocking: true });
  assert.throws(() => host.send({ type: 'send', id: chat.id, text: 'hello' }), /模型正在恢复，请稍后再试/);
  Object.assign(profile, { unlocking: false, locked: true });
  assert.throws(() => host.send({ type: 'send', id: chat.id, text: 'hello' }), /模型暂不可用.*模型设置/);
  assert.equal(lookups, 0);
  chat.error = '请先解锁模型';
  chat.quota = { queuedAt: 10, resetAt: 20, state: 'blocked', reason: '请先解锁原模型，再点击继续。' };
  const restored = host.view(chat.id).session;
  assert.match(restored.error!, /模型暂不可用.*模型设置/);
  assert.match(restored.quota!.reason!, /原模型暂不可用.*模型设置/);
  assert.equal(chat.error, '请先解锁模型');
  assert.equal(chat.quota.reason, '请先解锁原模型，再点击继续。');
  chat.error = '当前用户桌面尚未解锁或不可用，不能使用前台。';
  assert.equal(host.view(chat.id).session.error, chat.error);
});

test('written feedback stays local to the completed reply and follows annotation cleanup', async t => {
  const { host } = fixture(t);
  const a = host.create({ kind: 'chat' }), other = host.create({ kind: 'chat' });
  const originalView = host.view.bind(host);
  const current = originalView(a.id);
  t.mock.method(host, 'view', (id: string) => id === a.id ? { ...current, messages: [
    { id:'user', role:'user', at:1, text:'question' },
    { id:'pending', role:'assistant', at:2, text:'pending', running:true },
    { id:'reply', role:'assistant', at:3, text:'response' },
  ] } : originalView(id));
  assert.throws(() => host.replyFeedback(other.id, 'reply', '不允许跨会话'));
  assert.throws(() => host.replyFeedback(a.id, 'user', '只允许回复'));
  assert.throws(() => host.replyFeedback(a.id, 'pending', '只允许完成的回复'));
  assert.throws(() => host.replyFeedback(a.id, 'reply', 'x'.repeat(2001)));
  host.replyFeedback(a.id, 'reply', '  这里只在本机记录。  ');
  const annotations = host.catalog.annotations(a.id);
  assert.equal(annotations.replyFeedback.reply, '这里只在本机记录。');
  assert.equal(annotations.reactions.reply, undefined);
  assert.equal(annotations.reviews.reply, undefined);
  assert.equal(host.catalog.annotations(other.id).replyFeedback.reply, undefined);
  host.replyFeedback(a.id, 'reply', '');
  assert.equal(host.catalog.annotations(a.id).replyFeedback.reply, undefined);
  host.replyFeedback(a.id, 'reply', '更新');
  await host.forget(a.id);
  assert.equal(host.catalog.annotations(a.id).replyFeedback.reply, undefined);
});
