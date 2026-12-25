import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteMessage, readQuote, resolveQuote, quotedBody } from '../src/pi/message-quote';
import { editedInput } from '../src/pi/edit-input';
import { displayMessage, widgetQuestion } from '../src/pi/engine-history';
import type { Message } from '../src/pi/shared';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
const source: Message = {
  role: 'assistant',
  id: 'role-1',
  at: 1,
  text: '回顾**资料**与[原文](https://example.org) 。',
};
test('only a real same-session human or assistant passage can be quoted, including rendered spans', () => {
  const reply = quoteMessage(source, '资料与原文');
  assert.deepEqual(resolveQuote(reply, [source]), reply);
  assert.throws(() => resolveQuote(reply, []));
  assert.throws(() => resolveQuote(reply, [{ ...source, role: 'tool' }]));
  assert.throws(() => resolveQuote({ ...reply, role: 'user' }, [source]));
  assert.throws(() => resolveQuote({ ...reply, text: '伪造文本' }, [source]));
  assert.throws(() => resolveQuote(reply, [{ ...source, running: true }]));
  assert.throws(() => resolveQuote({ ...reply, text: 'a'.repeat(12001) }, [source]));
  const long = quoteMessage({ ...source, text: '及'.repeat(11999) + '🍁a' });
  assert.equal(long.clipped, true);
  assert.equal(long.text.length, 11999);
  assert.equal(readQuote({}, quotedBody('你好', reply)).replyTo, undefined);
});
test('edit, attachments and quote metadata survive native Pi entries without user text duplication', () => {
  const ref = quoteMessage(source);
  const wrap = (text: string) =>
    ({
      id: 'u',
      type: 'message',
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', timestamp: 20, content: [{ type: 'text', text }], forestReplyTo: ref },
    }) as SessionMessageEntry;
  const body = quotedBody('继续', ref);
  const m = wrap(body);
  assert.equal(displayMessage(m)?.text, '继续');
  assert.deepEqual(displayMessage(m)?.replyTo, ref);
  assert.equal(editedInput(m, '问题二').text, quotedBody('问题二', ref));
  assert.throws(() => editedInput(wrap('不匹配'), '拒绝'));
  const separator = '\n\n[附件资料 "a.txt"]\n';
  const original = wrap(body + separator + 'here\n[附件结束]');
  Object.assign(original.message, {
    forestMaterials: {
      length: body.length,
      files: [{ name: 'a.txt', start: body.length + separator.length, size: 4 }],
    },
  });
  const edited = editedInput(original, '请核对本轮数据');
  assert.equal(edited.text.slice(edited.materialIndex!.files[0].start).slice(0, 4), 'here');
  assert.deepEqual(edited.replyTo, ref);
  assert.equal(displayMessage(original)?.materials?.[0]?.text, 'here');
  assert.equal(displayMessage(original)?.text, '继续');
});

test('an edit resolves the exact card and keeps its HTML out of the visible quote', () => {
  const card = {
    ...source,
    role: 'tool' as const,
    tool: 'show_widget',
    widget: { title: '同名', html: '<p>原图</p>' },
  };
  const draft = quoteMessage(card, '角度 18°');
  const forged = { ...draft, widget: { selection: '角度 18°', source: '<p>替换</p>' } };
  const resolved = resolveQuote(forged, [
    { ...card, id: 'other', widget: { title: '同名', html: '<p>其他</p>' } },
    card,
  ]);
  const text = quotedBody('添加刻度', resolved);
  assert.match(text, /原图/);
  assert.doesNotMatch(text, /替换|其他/);
  assert.deepEqual(readQuote({ forestReplyTo: resolved }, text), { text: '添加刻度', replyTo: draft });
  assert.throws(() => resolveQuote(forged, [{ ...card, error: true }]));
  assert.throws(() => resolveQuote(forged, [{ ...card, id: 'other' }]));
  assert.throws(() => resolveQuote({ ...draft, text: '伪造' }, [card]));
});

test('an edit is verified against the original inputs, excluding code and unrelated turns', () => {
  const widget = { selection: '31°', source: '<script>untrusted()</script>' };
  const ref = { id: 'original', role: 'assistant' as const, text: '斜面', widget };
  const branch = [
    { id: 'input', type: 'message', message: { role: 'user', content: '斜面长 5 m，质量 10 kg' } },
    { id: 'original', type: 'message', message: { role: 'toolResult', toolName: 'show_widget', content: [] } },
    { id: 'other', type: 'message', message: { role: 'user', content: '另一张图' } },
    {
      id: 'revise',
      type: 'message',
      message: { role: 'user', content: quotedBody('加做功读数', ref), forestReplyTo: ref },
    },
    { id: 'unrelated', type: 'message', message: { role: 'user', content: '无关' } },
  ] as SessionMessageEntry[];
  const input = widgetQuestion(branch, 'revise');
  assert.match(input, /5 m，质量 10 kg/);
  assert.match(input, /加做功读数/);
  assert.match(input, /31°/);
  assert.doesNotMatch(input, /untrusted|script|另一张图|无关/);
});
