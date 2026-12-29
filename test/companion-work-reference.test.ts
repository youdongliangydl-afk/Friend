import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompanionCommand } from '../src/pi/companion-contract';
import { modelIdentity } from '../src/pi/companion-policy';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Message, Settings } from '../src/pi/shared';

async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-once-')));
  const folder = join(root, 'materials');
  mkdirSync(folder);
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
  const chat = host.catalog.create(settings, { kind: 'chat', workspace: folder, title: '合成评审' });
  const other = host.catalog.create(settings, { kind: 'chat', workspace: folder, title: '未选中' });
  const reads: string[] = [];
  const view = host.view.bind(host);
  const messages: Message[] = [
    { role: 'user', text: '超出三条', at: 1, id: 'first' },
    { role: 'user', text: '会话正文', at: 2, id: 'one', materials: [{name:'文件',text:'附件不发送'}] },
    { role: 'assistant', text: '密码=敏感样例', at: 3, id: 'two' },
    { role: 'user', text: '最后一条', at: 4, id: 'three' },
    { role: 'user', text: '排除旧工作区', priorWorkspace:true, at: 5, id: 'old' },
    { role: 'tool', text: '排除工具', at: 6, id: 'tool' },
    { role: 'assistant', text: '排除未完成', running:true, at: 7, id: 'running' },
  ];
  t.mock.method(host, 'view', (id: string) => {
    if (id === other.id || id === chat.id) reads.push(id);
    return id === chat.id ? { ...view(id), messages } : view(id);
  });
  const excluded = new Set<string>();
  const service = new CompanionService(host, manager, {
    workExclusions: () => new Set(excluded),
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
  await run({ op: 'pickSourceScope', kind: 'work' });
  await run({ op: 'source', kind: 'work', scope: folder, enabled: true, watch: false });
  const preview = async () => {
    const { materials } = await run({ op: 'materialPreview', kinds: ['work'], busyOnly: false });
    assert.ok(materials);
    const item = materials.items.find(i => i.title === chat.title);
    assert.ok(item?.canExcerpt);
    return { token:materials.token, id:item.id };
  };
  const expand = async (workExcerpt: { token:string; id:string }) => {
    const { materials } = await run({ op: 'materialPreview', workExcerpt });
    assert.ok(materials);
    const item = materials.items.find(i => i.title === chat.title);
    assert.ok(item);
    assert.notEqual(item.id, workExcerpt.id);
    assert.notEqual(materials.token, workExcerpt.token);
    return { op:'materialSelect' as const, token:materials.token, ids:[item.id] };
  };
  return { run, service, session, chat, reads, preview, expand, excluded };
}

test('Work 只向手选会话请求最近 3 条对话，换内容后须重新勾选，凭据仅用一次', async t => {
  const { run, service, session, chat, reads, preview, expand } = await fixture(t);
  const before = service.prefs();
  const metadata = await preview();
  assert.deepEqual(reads, []);
  const pick = await expand(metadata);
  assert.deepEqual(reads, [chat.id]);
  await assert.rejects(run({ ...pick, token:metadata.token, ids:[metadata.id] }));
  await assert.rejects(run({ ...pick, ids:[metadata.id] }));
  const { selection } = await run(pick);
  assert.ok(selection);
  const id = randomUUID();
  const send = () => service.send(session.id, id, '仅核对', () => {}, { materialToken: selection.token });
  send();
  const result = service.transient(session, id);
  assert.ok(result);
  assert.match(result.text, /会话正文/);
  assert.match(result.text, /已脱敏/);
  assert.match(result.text, /最后一条/);
  assert.doesNotMatch(result.text, /排除|附件不发送|敏感样例|未选中|超出三条/);
  assert.equal(service.transient(session, id), undefined);
  assert.throws(send);
  assert.deepEqual(service.prefs(), before);
  assert.doesNotMatch(JSON.stringify(await run({op:'view'})), /会话正文/);
});

test('Work 归档后不可展开，转托管后不能发送旧的确认结果', async t => {
  const { run, service, session, chat, reads, preview, expand } = await fixture(t);
  const request = await preview();
  chat.archived = true;
  await assert.rejects(expand(request));
  assert.deepEqual(reads, []);
  chat.archived = false;
  const {selection} = await run(await expand(await preview()));
  assert.ok(selection);
  chat.managed = true;
  assert.throws(() => service.send(session.id, randomUUID(), '核对', () => {}, {materialToken:selection.token}));
});

test('Work 撤销来源后不能引用，不读取隐藏或未选会话', async t => {
  const { run, preview, reads, expand } = await fixture(t);
  const request = await preview();
  await run({ op:'source', kind:'work', scope:'', enabled:false });
  await assert.rejects(expand(request));
  assert.deepEqual(reads, []);
});

test('完整会话只列授权内的元数据，读取全文不含附件、工具及旧工作区，撤权使本轮失效', async t => {
  const { run, service, session, chat, reads } = await fixture(t);
  chat.lastReplyId = 'two';
  const { ConversationSources } = await import('../src/pi/conversation-sources');
  const refs = new ConversationSources(service.host, {
    personal: target => service.workReferenceScope(target), visible: () => true,
  });
  const list = refs.list(session.id);
  assert.equal(list.length, 1);
  assert.deepEqual(reads, []);
  const ref = list[0];
  const preview = refs.preview(session.id, ref);
  assert.equal(preview.length, 4);
  const turn = refs.resolve(session.id, [ref]);
  assert.match(turn.text, /超出三条/);
  assert.match(turn.text, /最后一条/);
  assert.match(turn.text, /已脱敏/);
  assert.doesNotMatch(turn.text, /排除|附件不发送|敏感样例|未选中/);
  assert.ok(turn.current());
  await run({ op:'source', kind:'work', scope:'', enabled:false });
  assert.deepEqual(refs.list(session.id), []);
  assert.equal(turn.current(), false);
  assert.throws(() => refs.preview(session.id, ref));
  assert.throws(() => refs.resolve(session.id, [ref]));
  assert.deepEqual(reads, [chat.id, chat.id]);
});

test('完整 Work 引用不接受被撤销的模型范围', async t => {
  const { run, service, session, chat, reads } = await fixture(t);
  chat.lastReplyId = 'two';
  const { ConversationSources } = await import('../src/pi/conversation-sources');
  const refs = new ConversationSources(service.host, {
    personal: target => service.workReferenceScope(target), visible: () => true,
  });
  const [ref] = refs.list(session.id);
  const identity = modelIdentity(service.host, session.profileId);
  await run({ op: 'model', identity, allow: ['chat'] });
  assert.deepEqual(refs.list(session.id), []);
  assert.throws(() => refs.preview(session.id, ref));
  await run({ op: 'model', identity, allow: ['chat', 'apps'] });
  assert.throws(() => refs.resolve(session.id, [ref]));
  assert.deepEqual(reads, []);
});

test('单独排除会话立即阻止原文和旧摘录读取，不影响同项目的其他会话', async t => {
  const { run, service, session, chat, reads, preview, expand, excluded } = await fixture(t);
  chat.lastReplyId = 'two';
  const { ConversationSources } = await import('../src/pi/conversation-sources');
  const refs = new ConversationSources(service.host, {
    personal: target => service.workReferenceScope(target), visible: () => true,
  });
  const [ref] = refs.list(session.id);
  const turn = refs.resolve(session.id, [ref]);
  const oldSelection = await preview();
  excluded.add(chat.id);
  assert.equal(turn.current(), false);
  assert.throws(() => refs.preview(session.id, ref));
  await assert.rejects(expand(oldSelection));
  await assert.rejects(run({op:'materialSelect', token:oldSelection.token, ids:[oldSelection.id]}));
  assert.deepEqual(refs.list(session.id), []);
  const {materials} = await run({op:'materialPreview', kinds:['work'], busyOnly:false});
  assert.deepEqual(materials?.items.map(item => item.title), ['未选中']);
  assert.deepEqual(reads, [chat.id]);
});
