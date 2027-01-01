import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompanionCommand } from '../src/pi/companion-contract';
import { CompanionMaterials } from '../src/pi/companion-materials';
import { modelIdentity } from '../src/pi/companion-policy';
import { CompanionService } from '../src/pi/companion-service';
import { WorkDesk } from '../src/pi/work-desk';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-once-')));
  const folder = join(root, 'materials');
  mkdirSync(folder);
  writeFileSync(join(folder, 'one.md'), 'selected-summary-1');
  writeFileSync(join(folder, 'two.md'), 'selected-summary-2');
  writeFileSync(join(folder, 'skip.md'), 'unselected-body');
  const profile = { id: 'local', baseUrl: 'https://example.invalid/v1', model: 'fixture', active: true, locked: false };
  const settings: Settings = {
    profiles: [profile], defaultMode: 'followUp', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(join(root, 'profile'), '', {
    get: () => settings,
    model: () => ({ ...profile, modelProfileId: profile.id, apiKey: 'synthetic' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const session = host.create({ kind: 'assistant', profileId: profile.id });
  const owner = session.id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => false, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => folder,
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  const run = (command: CompanionCommand) => service.command({ owner, command, revision: service.policy.revision(owner) });
  const identity = modelIdentity(host, profile.id);
  await run({ op: 'model', identity, allow: ['chat', 'apps'] });
  await run({ op: 'pickSourceScope', kind: 'files' });
  await run({ op: 'source', kind: 'files', scope: folder, enabled: true, watch: false });
  const revoke = () => run({ op: 'source', kind: 'files', scope: '', enabled: false });
  const preview = async () => {
    const { materials } = await run({ op: 'materialPreview', kinds: ['files'], busyOnly: false });
    assert.ok(materials);
    const ids = materials.items.filter(item => /selected-summary-/.test(item.summary)).map(item => item.id);
    assert.equal(ids.length, 2);
    assert.equal(materials.items.length, 3);
    return { op: 'materialSelect', token: materials.token, ids } as const;
  };
  const select = async () => {
    const { selection } = await run(await preview());
    assert.ok(selection);
    return selection.token;
  };
  const send = (materialToken: string) => {
    const id = randomUUID();
    let dispatched = false;
    service.send(owner, id, '整理这份资料', () => { dispatched = true; }, { materialToken });
    assert.ok(dispatched);
    return id;
  };
  return { run, service, session, profile, preview, select, send, revoke, identity, folder };
}

test('本次资料仅交给当前请求勾选的摘录，不扩大主动关注，选取凭据只能消费一次', async t => {
  const { run, service, session, preview, send } = await fixture(t);
  const before = service.prefs();
  const pick = await preview();
  const { selection } = await run(pick);
  assert.ok(selection);
  const id = send(selection.token);
  const result = service.transient(session, id);
  assert.ok(result);
  assert.match(result.text, /selected-summary-1/);
  assert.match(result.text, /selected-summary-2/);
  assert.doesNotMatch(result.text, /skip\.md|unselected-body/);
  assert.ok(result.classes.includes('apps'));
  assert.equal(service.transient(session, id), undefined);
  assert.throws(() => send(selection.token));
  await assert.rejects(run(pick));
  const view = await run({ op: 'view' });
  assert.deepEqual(view.prefs, before);
  assert.doesNotMatch(JSON.stringify(view), /selected-summary|unselected-body/);
});

test('本次资料拒绝未列出的条目，撤销目录后不能确认旧预览', async t => {
  const { run, preview, revoke } = await fixture(t);
  const pick = await preview();
  await assert.rejects(run({ ...pick, ids: [pick.ids[0], randomUUID()] }));
  const again = await preview();
  await revoke();
  await assert.rejects(run(again));
  await assert.rejects(run({ op: 'materialPreview', kinds: ['files'], busyOnly: false }));
});

test('本次资料在选择后、发送前复查实际模型服务和读取授权', async t => {
  const { select, send, profile, revoke } = await fixture(t);
  const selected = await select();
  const prior = profile.baseUrl;
  profile.baseUrl = 'https://other.invalid/v1';
  assert.throws(() => send(selected));
  profile.baseUrl = prior;
  const next = await select();
  await revoke();
  assert.throws(() => send(next));
});

test('已经取出的本轮摘录在实际模型调用前仍受撤权约束', async t => {
  const { select, send, service, session, run, identity } = await fixture(t);
  const result = service.transient(session, send(await select()));
  assert.ok(result);
  assert.ok(result.current());
  await run({ op: 'model', identity, allow: ['chat'] });
  assert.equal(result.current(), false);
});

test('仅忙闲预览不包含文件名和原始内容，手动移除后不能带入请求', async t => {
  const { run, send, folder } = await fixture(t);
  const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  writeFileSync(join(folder, 'private-plan.md'), '私人安排 ' + date + ' 12:00 UTC 至 13:00 UTC\nprivate-detail');
  const { materials } = await run({ op: 'materialPreview', kinds: ['files'], busyOnly: true });
  assert.ok(materials);
  assert.equal(materials.items.length, 1);
  const [slot] = materials.items;
  assert.match(slot.summary, /12:00.*13:00/);
  assert.doesNotMatch(JSON.stringify(slot), /private-plan|private-detail|私人安排|selected-summary/);
  const { selection } = await run({ op: 'materialSelect', token: materials.token, ids: [slot.id] });
  assert.ok(selection);
  await run({ op: 'materialClear', token: selection.token });
  assert.throws(() => send(selection.token));
});

test('即使选择引用正文，系统日历的预览和本轮上下文仍限于忙闲时段', async () => {
  const materials = new CompanionMaterials();
  const start = Date.UTC(new Date().getUTCFullYear() + 1, 0, 2, 10, 30);
  const preview = await materials.list('owner', 1, 'model', ['calendar'], false, () => true, async kind => [{
    kind, key: 'private-event-id', title: '不公开的活动标题', text: '不公开的活动详情及地点',
    at: start, validUntil: start + 3_600_000,
  }]);
  assert.equal(preview.items.length, 1);
  const [item] = preview.items;
  assert.equal(item.title, '系统日历 · 安排时间');
  assert.match(item.summary, /10:30.*11:30/);
  const selection = materials.select('owner', preview.token, [item.id], () => true);
  const claimed = materials.claim('owner', selection.token);
  assert.match(claimed.text, /10:30.*11:30/);
  assert.doesNotMatch(JSON.stringify([preview, selection, claimed]), /private-event-id|活动标题|活动详情|地点/);
});

test('本人在主对话调整的规则会互斥，带资料的句子不能变更偏好或称呼', async t => {
  const { service, session, run, select } = await fixture(t);
  const local = (text: string) => service.send(session.id, randomUUID(), text, () => {
    assert.fail('个人偏好不应触发模型');
  }, { allowPreference: true });
  local('以后叫我小溪。');
  local('请重点关注试讲日程');
  const initial = await run({op:'view'});
  assert.equal(initial.prefs.name, '小溪');
  assert.deepEqual(initial.prefs.focus, ['试讲日程']);
  assert.equal(initial.prefs.preferenceOrigins?.[0].quote, '请重点关注试讲日程');
  assert.ok(initial.alerts.some(item => item.category === 'setting' && item.text.includes('关于你')));
  local('以后不再推荐试讲日程');
  const changed = await run({op:'view'});
  assert.deepEqual(changed.prefs.focus, []);
  assert.deepEqual(changed.prefs.exclude, ['试讲日程']);
  assert.equal(changed.prefs.preferenceOrigins?.length, 1);
  const token = await select();
  let sent = false;
  service.send(session.id, randomUUID(), '以后叫我大海', () => { sent = true; }, {allowPreference:true, materialToken:token});
  assert.equal(sent, true);
  assert.equal(service.prefs().name, '小溪');
  local('以后不要记住我的称呼');
  assert.equal(service.prefs().name, '');
  assert.throws(() => local('以后叫我大海'), /以后不记/);
  assert.equal(service.prefs().proactiveConsent, undefined);
});

test('单次确认可用于本人引用的对话，不能替代应用资料授权，失效后须重新确认', async t => {
  const { service, run, session, identity, profile } = await fixture(t);
  const host = service.host;
  host.companionAllows = service.allows;
  const view = await run({ op: 'model', identity, allow: [] });
  const requestId = randomUUID();
  const selection = { requestId, identity, revision: view.revision, attachments: [] };
  const grant = service.selectChatOnce(session.id, profile.id, selection);
  await host.update(session.id, { profileId: profile.id }, grant);
  const chip = { text: 'chat-reference', categories: ['chat' as const], current: () => true };
  const dispatch = () => grant.claim(session, {
    type: 'send', id: session.id, requestId, text: '引用', personalChat: true,
  }, false);
  assert.throws(() => service.send(session.id, requestId, '引用', dispatch,
    { chip: { ...chip, categories: ['chat', 'apps'] } }), /未获准/);
  service.send(session.id, requestId, '引用', dispatch, { chip });
  assert.match(service.transient(session, requestId)?.text ?? '', /chat-reference/);
  assert.throws(() => service.send(session.id, randomUUID(), '再发一条', dispatch), /外部模型/);
  assert.deepEqual(service.prefs().modelGrants, {});
  assert.equal(grant.allows(session, profile.id, requestId), true);
  service.invalidate();
  assert.equal(grant.allows(session, profile.id, requestId), false);
});

test('an overlay reference stays bound when its question also matches the local Work lookup', async t => {
  const { service, session } = await fixture(t);
  const owner = session.id;
  const text = '现在这版测过吗？';
  const captured: string[] = [];
  const desk = new WorkDesk(
    () => true,
    { input: ({ request }: { request: string }) => { captured.push(request); return true; } } as unknown as ConstructorParameters<typeof WorkDesk>[1],
    {} as ConstructorParameters<typeof WorkDesk>[2],
    {} as ConstructorParameters<typeof WorkDesk>[3],
    (id, key) => service.hasPendingReference(id, key),
  );
  for (const voice of [false, true]) {
    const request = randomUUID();
    const turn = { owner, request, text, voice, at: Date.now() };
    const chip = { text: 'Work 会话「报名表」', categories: ['apps' as const, 'chat' as const], current: () => true };
    service.send(owner, request, text, () => {
      assert.equal(service.hasPendingReference(owner, request), true);
      assert.equal(service.hasPendingReference('another-owner', request), false);
      assert.equal(desk.input(turn), false);
    }, { chip });
    assert.match(service.transient(session, request)?.text ?? '', /报名表/);
    assert.equal(service.hasPendingReference(owner, request), false);
    assert.equal(service.transient(session, request), undefined);
  }
  assert.deepEqual(captured, []);
  const request = randomUUID();
  assert.equal(desk.input({ owner, request, text, voice: false, at: Date.now() }), true);
  assert.deepEqual(captured, [request]);
});
