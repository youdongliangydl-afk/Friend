import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchMessages, searchMessages } from '../src/pi/search';
import type { Message, Session } from '../src/pi/shared';

const messages: Message[] = [
  {
    id: 'u',
    role: 'user',
    text: '先看龙眼地图，再核对 C++ 版本。',
    at: 1,
    materials: [{ name: 'notes.txt', text: '附件内容' }],
  },
  {
    id: 'a',
    role: 'assistant',
    text: '## 龙眼**地图**\n[产地清单](https://example.org/hidden)\n\n```text\n**保留星号**\n```',
    at: 2,
  },
  { id: 'inflight', role: 'assistant', text: '未完成', running: true, at: 3 },
  { id: 't', role: 'tool', text: '工具内容', at: 4 },
];
test('global search keeps the last public matching message, literal terms and visible Markdown', () => {
  const lookup = (q: string) => matchMessages(q, 's', messages);
  assert.equal(lookup('龙眼地图')?.messageId, 'a');
  assert.match(lookup('龙眼地图')!.excerpt, /龙眼地图 产地清单/);
  assert.equal(lookup('**保留星号**')?.messageId, 'a');
  assert.equal(lookup('c++')?.messageId, 'u');
  assert.equal(lookup('Notes.TXT')?.excerpt, 'notes.txt');
  for (const query of ['', '.*', '附件内容', '未完成', '工具内容', 'hidden'])
    assert.equal(lookup(query), undefined);
  const long = matchMessages('地图', 's', [
    { ...messages[1], text: '['.repeat(70000) + '地图' + '字'.repeat(300) },
  ]);
  assert.ok(long && long.excerpt.length < 110);
});
test('search isolates unavailable or mismatched sessions and retries are independent', async () => {
  const read = (id: string) => {
    if (id === 'missing') throw new Error('unavailable');
    const failed = id === 'broken';
    return {
      session: {
        id: id === 'mismatch' ? 'other' : id,
        status: failed ? 'failed' : 'idle',
        error: failed ? 'broken' : undefined,
      } as Session,
      messages: failed ? [] : messages,
    };
  };
  const r = await searchMessages(' 地图 ', ['ok', 'ok', 'missing', 'broken', 'mismatch'], read);
  assert.equal(r.skipped, 3);
  assert.deepEqual(
    r.hits.map((x) => x.id),
    ['ok'],
  );
  assert.equal((await searchMessages('地图', ['ok'], read)).skipped, 0);
});
test('search rejects invalid batches before opening any session', async () => {
  let reads = 0;
  const read = () => {
    reads++;
    throw new Error();
  };
  await assert.rejects(searchMessages(' ', ['s'], read), /无效/);
  await assert.rejects(searchMessages('a'.repeat(201), ['s'], read), /无效/);
  await assert.rejects(searchMessages('词', [''], read), /无效/);
  await assert.rejects(searchMessages('词', Array(9).fill('id'), read), /无效/);
  assert.equal(reads, 0);
});
