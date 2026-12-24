import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { highlightMarkdownCode, markdownCodeLanguage, splitMarkdownFences } from '../src/renderer/markdown-code';
import { Markdown } from '../src/renderer/ui';

test('fences follow their own width and preserve line endings, whitespace and literal backticks', () => {
  const source = 'const text = "```";\r\n```\r\n  \r\n';
  const markdown = 'before\r\n````ts title=demo\r\n' + source + '````\r\nafter';
  assert.deepEqual(splitMarkdownFences(markdown), [
    { kind: 'markdown', text: 'before\r\n' },
    { kind: 'code', source, language: 'ts', closed: true },
    { kind: 'markdown', text: 'after' },
  ]);
  assert.deepEqual(splitMarkdownFences('Inline ```example``` stays inline.'), [
    { kind: 'markdown', text: 'Inline ```example``` stays inline.' },
  ]);
  assert.deepEqual(splitMarkdownFences('    ```sh\n    echo hi\n    ```'), [
    { kind: 'code', source: '    echo hi\n', language: 'sh', closed: true },
  ]);
});

test('Lezer marks known code without changing the copied source and leaves draft or unknown code plain', () => {
  const source = 'const n: number = 42; // keep this\n';
  const lang = markdownCodeLanguage('TS');
  assert.equal(lang.label, 'TypeScript');
  const highlighted = highlightMarkdownCode(source, lang.filename, true);
  assert.equal(highlighted.map(token => token.text).join(''), source);
  assert(highlighted.some(token => token.text === 'const' && token.className?.includes('tok-keyword')));
  assert(highlighted.some(token => token.text === '42' && token.className?.includes('tok-number')));
  assert.deepEqual(highlightMarkdownCode(source, lang.filename, false), [{ text: source }]);
  assert.deepEqual(highlightMarkdownCode(source, markdownCodeLanguage('unknown').filename, true), [{ text: source }]);
  assert.deepEqual(splitMarkdownFences('```\nline'), [{ kind: 'code', source: 'line', language: '', closed: false }]);
});

test('Markdown settings and copy controls stay outside searchable pre > code text', () => {
  const source = 'const value = 42;\n';
  const html = renderToStaticMarkup(createElement(Markdown, { text: '```js\n' + source + '```' }));
  assert.match(html, /data-code-language="JavaScript"/);
  assert.match(html, /aria-label="复制代码"/);
  assert.doesNotMatch(html, />JavaScript</);
  assert.doesNotMatch(html, />复制</);
  const content = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1];
  assert.match(content ?? '', /class="tok-keyword">const</);
  assert.equal(content?.replace(/<\/?span\b[^>]*>/g, ''), source);
});

test('extra fenced languages retain the source, with tokens for keywords or literals', () => {
  for (const [hint, source] of [['py', 'print("hello")'], ['sql', 'SELECT 1'], ['bash', 'echo "Friend"'], ['yml', 'enabled: true']]) {
    const tokens = highlightMarkdownCode(source, markdownCodeLanguage(hint).filename, true);
    assert.equal(tokens.map(token => token.text).join(''), source);
    assert(tokens.some(token => token.className), hint);
  }
});

test('blank lines after a fenced block do not obscure the following heading', () => {
  const html = renderToStaticMarkup(createElement(Markdown, { text: '```js\nconst a = 42;\n```\n\n### 接下来\n\n确定发布范围。' }));
  assert.match(html, /<h3>接下来<\/h3>/);
});
