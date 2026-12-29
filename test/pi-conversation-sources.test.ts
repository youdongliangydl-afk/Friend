import assert from 'node:assert/strict';
import test from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import type { PiHost } from '../src/pi/host';
import { ConversationSources } from '../src/pi/conversation-sources';
import {
  conversationLink, parseConversationLink, requireReferenceQuestion,
} from '../src/pi/conversation-reference';

function fixture() {
  const session = (id: string, patch: Partial<StoredSession> = {}) => ({
    id, title: '复盘', kind: 'chat', workspace: '/workspace/report', status: 'idle',
    updated: 1, lastReplyId: 'last', ...patch,
  }) as StoredSession;
  const source = session('one');
  const target = session('target');
  const sessions = new Map([source, target, session('two'), session('hidden'), session('other', { workspace:'/other' }),
    session('private', { privateAssignmentHistory:true }), session('managed', { managed:true }),
    session('child', { parentId:'one' }), session('detached', { detachedAssignment:true }),
    session('archived', { archived:true }), session('empty', { lastReplyId:undefined }),
  ].map(s => [s.id, s]));
  const reads: string[] = [];
  const host = {
    catalog: { sessions },
    view(id: string) {
      reads.push(id);
      return { session: sessions.get(id), messages: [
        {role:'user', text:'引用的旧要求'}, {role:'assistant', text:'答复 ' + id},
      ] };
    },
  } as unknown as PiHost;
  return { source, target, reads, refs: new ConversationSources(host, {
    personal: () => undefined, visible: id => id !== 'hidden',
  }) };
}

test('会话链接只定位原会话，不接受未知参数或外部 URL，只有引用时不发送', () => {
  assert.equal(parseConversationLink(conversationLink('one_1-2')), 'one_1-2');
  for (const text of ['friend://conversation/one#other', 'friend://conversation/one/../two',
    'friend://conversation/one?x=1', 'https://conversation/one', 'one']) assert.equal(parseConversationLink(text), undefined);
  assert.throws(() => requireReferenceQuestion('〔会话1〕 ， 〔会话2〕？'));
  assert.throws(() => requireReferenceQuestion('friend://conversation/one-2'));
  assert.throws(() => requireReferenceQuestion('@〔立即派工〕'));
  assert.doesNotThrow(() => requireReferenceQuestion('〔会话1〕和〔会话2〕有哪些差异？'));
});

test('同名按唯一会话读取，伪造及授权范围外的来源在读取前拒绝整组', () => {
  const { source, target, refs, reads } = fixture();
  const choices = refs.list(target.id);
  assert.deepEqual(choices.map(s => s.id), ['one', 'two']);
  const [first, second] = choices;
  assert.throws(() => refs.resolve(target.id, [first, {...second, id:'other'}]));
  assert.throws(() => refs.resolve(target.id, [first, first]));
  assert.throws(() => refs.resolve(target.id, [{...second, version:first.version}]));
  assert.throws(() => refs.resolve(second.id, [first]));
  assert.deepEqual(reads, []);
  const context = refs.resolve(target.id, [second, first]);
  assert.match(context.text, /答复 two.*答复 one/u);
  assert.deepEqual(reads, ['two', 'one']);
  assert.ok(context.current());
  source.archived = true;
  assert.equal(context.current(), false);
  assert.throws(() => refs.preview(target.id, first));
  assert.deepEqual(reads, ['two', 'one']);
});

test('换项目、换模型或来源修改后不沿用旧版本', () => {
  const { source, target, refs, reads } = fixture();
  const [first] = refs.list(target.id);
  target.profileId = 'new';
  assert.throws(() => refs.preview(target.id, first));
  target.profileId = undefined;
  source.updated++;
  assert.throws(() => refs.preview(target.id, first));
  target.workspace = '/not-this';
  assert.deepEqual(refs.list(target.id), []);
  assert.deepEqual(reads, []);
});

test('行内引用按草稿顺序绑定，同名分开，只有链接、手输标签、切换与删除后不触发读取', async () => {
  const { insertConversation, conversationSubmission, conversationTags, retainConversationTags } =
    await import('../src/pi/renderer/conversation-draft');
  const { refs, target } = fixture();
  const [a,b] = refs.list(target.id);
  const first = insertConversation(target.id, '@', 0, 1, { source: a, origin:'mention' });
  assert.throws(() => conversationSubmission(target.id, first.value), /请再写下/);
  assert.throws(() => conversationSubmission('other', first.value + '总结'), /无权访问/);
  assert.throws(() => insertConversation(target.id, first.value, 0, 0, { source:a, origin:'link' }), /已在草稿/);
  const {value} = insertConversation(target.id, first.value, 0, 0, { source:b, origin:'link' });
  const rows = conversationTags(target.id, value);
  assert.notEqual(rows[0].tag, rows[1].tag);
  assert.equal(rows[0].selected?.origin, 'link');
  const submission = conversationSubmission(target.id, value + '比较');
  assert.equal(submission.text, '〔会话1〕 〔会话2〕 比较');
  assert.deepEqual(submission.conversationRefs?.map(ref => ref.id), [b.id, a.id]);
  assert.doesNotMatch(JSON.stringify(submission), /复盘/);
  retainConversationTags(target.id, '');
  assert.throws(() => conversationSubmission(target.id, value + '比较'), /无权访问/);
});
