import assert from 'node:assert/strict';
import test from 'node:test';
import { withoutImages } from '../src/pi/edit-input';
import {
  contextImageMediaUsage,
  conversationImageMediaUsage,
  dataUrlBytes,
  IMAGE_MEDIA_BUDGET_BYTES,
  imageMediaMiB,
  imageMediaUsage,
} from '../src/pi/image-budget';
import type { Message } from '../src/pi/shared';

test('data URL byte accounting handles padding and the image budget flips only when exceeded', () => {
  assert.equal(dataUrlBytes('data:image/png;base64,YQ=='), 1);
  assert.equal(dataUrlBytes('data:image/png;base64,QUJD'), 3);
  assert.equal(dataUrlBytes('QUJD'), 3);
  const imageName = 'photo.png';
  const textName = 'note.txt';
  const preamble = '请看这两份附件。\n\n[附件资料 ' + JSON.stringify(textName) + ']\n';
  const notes = '文本附件内容';
  const full =
    preamble + notes + '\n[附件结束]\n\n[图片附件 ' + imageName + ']';
  const message = {
    id: 'u1',
    role: 'user' as const,
    at: 1,
    text: preamble.slice(0, '请看这两份附件。'.length),
    materials: [{ name: textName, text: notes }, { name: imageName, image: 'data:image/png;base64,QUJD' }],
  } satisfies Message;
  const usage = imageMediaUsage([message], 4);
  assert.deepEqual(usage, { count: 1, bytes: 3, overBudget: false });
  assert.equal(imageMediaUsage([message], 2).overBudget, true);
  assert.equal(imageMediaUsage([]).count, 0);
  assert.equal(IMAGE_MEDIA_BUDGET_BYTES, 16 * 1024 * 1024);
  assert.equal(imageMediaMiB(IMAGE_MEDIA_BUDGET_BYTES), '16.0');
  assert.equal(imageMediaMiB(IMAGE_MEDIA_BUDGET_BYTES + 1), '16.1');
  assert.equal(full.includes(notes), true);
});

test('withoutImages keeps authored text and text attachments but drops image markers and offsets', () => {
  const textName = 'a.txt';
  const body = '原文\n\n[附件资料 ' + JSON.stringify(textName) + ']\n内容\n[附件结束]\n\n[图片附件 pic.png]';
  const start = body.indexOf('内容');
  const replyTo = { id: 'q1', role: 'user' as const, text: '此前的引用' };
  const input = {
    text: body,
    images: [{ data: 'YQ==', mimeType: 'image/png' }],
    materialIndex: {
      length: '原文'.length,
      files: [
        { name: textName, start, size: 2 },
        { name: 'pic.png', start: 0, size: 0, image: 0 },
      ],
    },
    replyTo,
  };
  const stripped = withoutImages(input);
  assert.equal(stripped.text, '原文\n\n[附件资料 ' + JSON.stringify(textName) + ']\n内容\n[附件结束]');
  assert.equal(stripped.text.includes('图片附件'), false);
  assert.equal(stripped.images, undefined);
  assert.deepEqual(stripped.replyTo, replyTo);
  assert.equal(stripped.materialIndex?.length, 2);
  assert.deepEqual(stripped.materialIndex?.files, [
    { name: textName, start: stripped.text.indexOf('内容'), size: 2 },
  ]);
  const textOnly = { text: '原文', replyTo };
  assert.equal(withoutImages(textOnly), textOnly);
});

test('conversation image budget includes earlier user images after later text-only messages', () => {
  const image = 'data:image/png;base64,QUJD';
  const messages = [
    { id: 'u1', role: 'user', at: 1, text: 'first', materials: [{ name: 'a.png', image }] },
    { id: 'a1', role: 'assistant', at: 2, text: 'ok' },
    { id: 'u2', role: 'user', at: 3, text: 'second', materials: [{ name: 'note.txt', text: 'hi' }] },
    { id: 'u3', role: 'user', at: 4, text: 'later text only' },
  ] satisfies Message[];
  assert.deepEqual(conversationImageMediaUsage(messages), { count: 1, bytes: 3, overBudget: false });
  assert.equal(conversationImageMediaUsage(messages, 2).overBudget, true);
  assert.equal(conversationImageMediaUsage([]).count, 0);
});

test('contextImageMediaUsage counts current-context image blocks from user and tool-result content', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'toolResult', content: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }] },
    { role: 'user', content: 'plain text' },
  ];
  assert.deepEqual(contextImageMediaUsage(messages), { count: 2, bytes: 6, overBudget: false });
  assert.equal(contextImageMediaUsage(messages, 5).overBudget, true);
  assert.deepEqual(contextImageMediaUsage([]), { count: 0, bytes: 0, overBudget: false });
});
