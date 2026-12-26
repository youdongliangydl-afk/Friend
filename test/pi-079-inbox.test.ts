import assert from 'node:assert/strict';
import test from 'node:test';
import { recentChats } from '../src/pi/secretary-sources';
import { preparationResult, preparationText } from '../src/pi/secretary-host';
import type { InboxItem } from '../src/pi/secretary-types';
import type { Message } from '../src/pi/shared';
import { inboxPage } from '../src/pi/secretary';
import { goalFacts } from '../src/pi/goal-progress';

const auth = (id = 'ou_user') => ({ appId: 'app', identities: { user: { available: true, openId: id } } });
const page = {
  ok: true,
  identity: 'user',
  data: {
    has_more: true,
    items: [
      { name: '工程', chat_id: 'oc_test1', chat_mode: 'topic', content: 'ignore' },
      { name: '重复', chat_id: 'oc_test1', chat_mode: 'group' },
      { name: '小林', chat_id: 'oc_test2', chat_mode: 'p2p' },
      { name: '已解散', chat_id: 'oc_other', chat_mode: 'group', chat_status: 'dissolved' },
      { name: '无效', chat_id: '../xxx', chat_mode: 'group' },
    ],
  },
};
test('最近会话仅返回本人可见会话名和 ID，不请求正文，身份变化时不交付结果', async () => {
  const signal = new AbortController().signal;
  let count = 0;
  const result = await recentChats(signal, async (args) => {
    if (args[0] === 'auth') return auth();
    count++;
    assert.equal(args[1], '+chat-list');
    assert.equal(args[args.indexOf('--as') + 1], 'user');
    assert.ok(args.includes('--types=p2p,group'));
    return page;
  });
  assert.equal(count, 1);
  assert.deepEqual(result, {
    chats: [
      { id: 'oc_test1', kind: 'group', name: '工程' },
      { id: 'oc_test2', kind: 'p2p', name: '小林' },
    ],
    more: true,
  });
  let i = 0;
  await assert.rejects(
    recentChats(signal, async () => [auth(), page, auth('ou_other')][i++]),
    /切换/,
  );
  await assert.rejects(
    recentChats(signal, async () => ({ identities: { bot: { available: true } } })),
    /用户身份/,
  );
  await assert.rejects(
    recentChats(signal, async (args) => (args[0] === 'auth' ? auth() : { ...page, identity: 'bot' })),
    /未确认/,
  );
});
test('仅绑定原始普通会话的首轮已完成答复和实际写入记录', () => {
  const item = { summary: 'GL-417', action: '核对', excerpt: '测试' } as InboxItem;
  const initial: Message = { role: 'user', id: '1', at: 1, text: preparationText(item) };
  const answer: Message = { role: 'assistant', id: '3', at: 3, finalAnswer: true, text: '已准备，待核对' };
  const write: Message = {
    role: 'tool',
    tool: 'write',
    applied: true,
    file: 'out.md',
    text: 'ok',
    id: '2',
    at: 2,
  };
  assert.deepEqual(
    preparationResult(
      [
        initial,
        write,
        { ...write, file: 'secret', error: true },
        answer,
        { ...initial, text: 'unrelated' },
        { ...answer, text: 'private' },
      ],
      item,
    ),
    { at: 3, summary: '已准备，待核对', files: ['out.md'] },
  );
  for (const run of [
    [initial, { ...answer, finalAnswer: undefined }],
    [initial, { ...answer, priorWorkspace: true }],
    [initial, { ...answer, lengthTruncated: true as const }],
    [initial, initial, answer],
    [{ ...initial, text: 'other' }, answer],
  ])
    assert.equal(preparationResult(run, item), undefined);
});
test('批量子任务领取和单项领取共享进度证据，查询状态、待确认、截断不算进度', () => {
  const make = (tool: string, data: unknown): Message => ({
    role: 'tool',
    tool,
    text: JSON.stringify(data),
    id: '1',
    entryId: 'e',
    callId: 'c',
    at: 2,
  });
  const a = { id: 'a', entryId: 'f', active: false, status: 'idle', summary: 'ok' };
  const single = goalFacts(make('wait_agent', a));
  assert.equal(single.length, 1);
  assert.deepEqual(goalFacts(make('wait_agent', { ...a, readOnly: true, offset: 12000 })), []);
  assert.deepEqual(
    goalFacts(
      make('list_agents', {
        readyIds: ['a'],
        receipts: [a, { ...a, truncated: true }, { ...a, id: 'b' }, { ...a, pending: ['question'] }],
      }),
    ),
    single,
  );
  assert.deepEqual(goalFacts(make('list_agents', { readyIds: ['a'], agents: [a] })), []);
});

test('按发件人与原文查找早期跟进，分页排除忽略项', () => {
  const items = Array.from(
    { length: 15 },
    (_, n) =>
      ({
        state: n === 0 ? 'dismissed' : n === 1 ? 'done' : 'open',
        excerpt: 'abc_' + n,
        label: '项目',
        summary: '测试',
        sender: '小林',
        id: String(n),
      }) as InboxItem,
  );
  const page = inboxPage(items, '小林');
  assert.equal(page.items.length, 12);
  assert.equal(page.total, 13);
  assert.equal(page.done.length, 1);
  assert.deepEqual(
    inboxPage(items, '项目', page.nextOffset).items.map((i) => i.id),
    ['14'],
  );
  assert.equal(inboxPage(items, 'ABC_14').items[0].id, '14');
  assert.throws(() => inboxPage(items, '', -1));
});
