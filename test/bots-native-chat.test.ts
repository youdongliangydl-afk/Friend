import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bot, BotAction, BotFile, BotGroup, BotReply } from '../src/pi/bots-contract';
import { quoteMessage } from '../src/pi/message-quote';
import { createRoomDraft, roomControl, roomFile, roomMembers, roomMessage, roomView } from '../src/pi/renderer/bots-native-chat';
import { botMentionOptions } from '../src/pi/renderer/mention-options';
import type { Settings } from '../src/pi/shared';

const bots: Bot[] = [
  { id: 'writer', name: '小林', duty: '报名页', color: 'blue', created: 1, references: [] },
  { id: 'reviewer', name: '小禾', duty: '确认名额', color: 'green', created: 1, references: [] },
  { id: 'outsider', name: '外组成员', duty: '同名文件', color: 'red', created: 1, references: [] },
];
const version: BotFile = {
  id: 'f1', groupId: 'room', botId: 'writer', name: '报名页.html', format: 'html', version: 1, at: 1,
  bytes: 42, digest: 'sum',
};
const group: BotGroup = {
  id: 'room', name: '春日读书会', members: ['writer', 'reviewer'], created: 1, updated: 2,
  status: 'deciding', revision: 3, speaker: 'writer',
  files: [version, {...version, id: 'other', groupId: 'other'}],
  messages: [
    { id: 'a', botId: 'writer', text: '建议使用 24 个名额。', at: 1, fileIds: ['f1'] },
    { id: 'b', botId: 'reviewer', text: '同意这个名额。', at: 2, replyTo: 'a' },
    { id: 'external', botId: 'outsider', text: '别的组', at: 2 },
    { id: 'c', text: '按 24 人。', at: 2, replyTo: 'external' },
  ],
};
const settings: Settings = {
  profiles: [
    { id: 'model', model: 'local', baseUrl: 'http://localhost', locked: false, active: true },
    { id: 'locked', model: 'other', baseUrl: 'http://localhost', locked: true, active: false },
  ],
  defaultMode: 'steer', permission: 'ask', webProvider: 'none', webConfigured: false,
};
const members = roomMembers(group, bots);
const { view, authors, speaker } = roomView(group, members, settings);
const reply: BotReply = {
  state: { bots, groups: [group], memories: { items: [], allowed: { personal: false, work: false, bots: false } }, revision: 3 },
};

function pendingReply() {
  let complete: (value: BotReply) => void = () => assert.fail('Promise 未建立');
  const promise = new Promise<BotReply>(resolve => { complete = resolve; });
  return { promise, resolve: complete };
}

test('原生消息投影绑定组内作者和引用，没有可供旧会话读取的项目', () => {
  assert.equal(view.session.id, 'bot-room:room');
  assert.equal(view.session.managed, true);
  assert.equal(view.session.hidden, true);
  assert.equal(view.session.workspace, '');
  assert.deepEqual(view.messages.map(m => [m.id, m.role, m.replyTo?.id]), [
    ['a', 'assistant', undefined], ['b', 'assistant', 'a'], ['c', 'user', undefined],
  ]);
  assert.deepEqual([...authors], [['a', '小林'], ['b', '小禾']]);
  assert.equal(speaker, '小林');
  assert.deepEqual(botMentionOptions(members, '').map(option => option.value), ['writer', 'reviewer']);
  assert.equal(botMentionOptions(members, '确认')[0]?.label, '小禾');
  assert.deepEqual(botMentionOptions(members, '外组成员'), []);
});

test('原生用量保留真实零和已核实的部分用量，缺失维持未知', () => {
  assert.deepEqual(view.metrics, { total: undefined, missingTotals: 1 });
  assert.deepEqual(roomView({ ...group, usage: 0 }, members, settings).view.metrics, { total: 0, missingTotals: undefined });
  assert.deepEqual(roomView({ ...group, usage: 42, usageMissing: 1 }, members, settings).view.metrics,
    { total: 42, missingTotals: 1 });
  assert.equal(roomView({ ...group, messages: [] }, members, settings).view.metrics, undefined);
});

test('续改携带精确文件版本和群修订，引用与文件均来自当前组', () => {
  const quote = quoteMessage(view.messages[0]);
  assert.deepEqual(roomMessage(group, members, view.messages, '改报名按钮', quote, 'f1'), {
    type: 'message', groupId: 'room', text: '@小林 改报名按钮', replyTo: 'a', fileId: 'f1', revision: 3,
  });
  assert.equal(roomMessage(group, members, view.messages, '@小林，改报名按钮', undefined, 'f1').text, '@小林，改报名按钮');
  assert.equal(roomFile(group, 'other'), undefined);
  assert.throws(() => roomMessage(group, members, view.messages, '请修改', undefined, 'other'), /不可用/);
  assert.throws(() => roomMessage(group, members, view.messages, '继续', { ...quote, id: 'external' }), /找不到原消息/);
  assert.throws(() => roomMessage(group, members, view.messages, '查看 friend://conversation/work-id'), /本组消息/);
  assert.throws(() => roomMessage({ ...group, status: 'executing' }, members, view.messages, '继续'), /结束当前执行/);
});

test('群输入控件仅能提交本组模型和停止动作', () => {
  const id = view.session.id;
  assert.deepEqual(roomControl(group, settings, { type: 'stop', id }), { type: 'stop', groupId: 'room' });
  assert.deepEqual(roomControl(group, settings, { type: 'thinking', id, profileId: 'model', choice: 'high' }),
    { type: 'model', groupId: 'room', profileId: 'model', thinkingChoice: 'high' });
  assert.throws(() => roomControl(group, settings, { type: 'stop', id: 'bot-room:other' }), /当前讨论组/);
  assert.throws(() => roomControl(group, settings, { type: 'compact', id }), /不支持/);
  assert.throws(() => roomControl(group, settings, { type: 'update', id, patch: { profileId: 'locked' } }), /不可用/);
  assert.throws(() => roomControl(group, settings, { type: 'update', id, patch: { profileId: 'model', permission: 'auto' } }), /不支持/);
});

test('失败保留本组草稿，同时发送只接受一次，成功后清空', async () => {
  const request = roomMessage(group, members, view.messages, '最初草稿');
  const draft = createRoomDraft('room', '最初草稿');
  const other = createRoomDraft('other', '另一组');
  await assert.rejects(draft.send(request, async () => { throw Error('发送失败'); }), /发送失败/);
  assert.deepEqual(draft.snapshot(), { text: '最初草稿', sending: false, warning: '' });
  await assert.rejects(other.send(request, async () => assert.fail('跨组调用')), /切换/);
  const pending = pendingReply();
  const sending = draft.send(request, () => pending.promise);
  await assert.rejects(draft.send(request, async () => assert.fail('重复调用')), /正在发送/);
  pending.resolve(reply);
  await sending;
  assert.equal(draft.snapshot().text, '');
  assert.equal(other.snapshot().text, '另一组');
});

test('同组草稿写入在发送前串行，继续打字的新草稿在确认后保留', async () => {
  const draft = createRoomDraft('room', '');
  const gate = pendingReply();
  const actions: BotAction[] = [];
  const act = async (action: BotAction) => {
    actions.push(action);
    return action.type === 'message' ? gate.promise : reply;
  };
  draft.write('发布前修改', act);
  const request = roomMessage(group, members, view.messages, '发布前修改');
  const sending = draft.send(request, act);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions.map(action => action.type), ['draft', 'message']);
  draft.write('下一条草稿', act);
  assert.equal(draft.snapshot().text, '下一条草稿');
  gate.resolve(reply);
  await sending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions.at(-1), { type: 'draft', groupId: 'room', text: '下一条草稿' });
  assert.deepEqual(draft.snapshot(), { text: '下一条草稿', sending: false, warning: '' });
});
