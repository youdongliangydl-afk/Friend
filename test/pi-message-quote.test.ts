import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteMessage, readQuote, resolveQuote, quotedBody } from '../src/pi/message-quote';
import { editedInput } from '../src/pi/edit-input';
import { displayMessage } from '../src/pi/engine-history';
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
