import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Message } from '../src/pi/shared';
import { Citations, collectCitations } from '../src/pi/renderer/Citations';

function page(tool: string, label: string, state: Partial<Message> = {}, path = 'a'): Message {
  return {
    role: 'tool', id: label, at: 1, tool, text: JSON.stringify({ text: '正文' }),
    sources: [{ title: label, url: 'https://example.org/' + path }], ...state,
  };
}
const full = page('browser_read', '完整');
const partial = page('fetch_url', '部分', { truncated: true });
const candidate = page('web_search', '候选');

test('sources prefer complete body over partial over search in any order', () => {
  for (const messages of [[candidate, partial, full], [full, partial, candidate], [partial, full, candidate]]) {
    assert.deepEqual(collectCitations(messages), [
      { url: 'https://example.org/a', title: '完整', read: true, partial: false },
    ]);
  }
  for (const messages of [[candidate, partial], [partial, candidate]]) {
    assert.deepEqual(collectCitations(messages), [
      { url: 'https://example.org/a', title: '部分', read: true, partial: true },
    ]);
  }
});
test('failed, denied, cancelled and empty receipts never mark a URL as read', () => {
  for (const patch of [
    { error: true }, { outcome: 'cancelled' }, { httpStatus: 404 }, { running: true },
    { failureKind: 'timeout' }, { text: '{"text":"  "}' }, { text: '' },
  ]) {
    const [entry] = collectCitations([candidate, { ...partial, ...patch }]);
    assert.equal(entry?.read, false);
  }
});
test('the inline counter distinguishes truncated pages and keeps the source filters', () => {
  const html = renderToStaticMarkup(createElement(Citations, {
    messages: [partial, page('browser_open','页面',{},'b'), page('academic_search','论文',{},'c')],
    openUrl: () => {},
  }));
  assert.match(html, /3 个来源 · 已读取 2 页/);
  assert.match(html, /其中部分读取 1 页/);
  assert.match(html, />部分读取</);
  assert.match(html, /title="复制来源清单"/);
});
