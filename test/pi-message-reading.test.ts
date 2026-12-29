import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { codeTokenLines, highlightMarkdownCode } from '../src/renderer/markdown-code';
import { codeLocation, lineTarget } from '../src/renderer/markdown-location';
import { Markdown } from '../src/renderer/ui';

function answer(text: string, canOpen = true) {
  return renderToStaticMarkup(createElement(Markdown, {
    text, chapterNavigation: true, onOpenLine: canOpen ? () => {} : undefined,
  }));
}

test('long answers navigate only their own top-level headings, including repeated titles', () => {
  const prose = '## 核对\n正文\n> # 引用\n\n```md\n# 代码\n```\n## 核对\n更多';
  assert.doesNotMatch(answer(prose), /<nav/);
  const html = answer(prose + '\n### **结论**');
  const nav = html.match(/<nav[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.match(nav, /本次答复目录/);
  assert.equal((nav.match(/title="核对"/g) ?? []).length, 2);
  assert.match(nav, /title="结论"/);
  assert.doesNotMatch(nav, /引用|代码/);
  assert.match(answer(prose + '句'.repeat(800)), /本次答复目录/);
});

test('line navigation requires explicit, consistent, workspace-relative ranges', () => {
  assert.deepEqual(codeLocation('file="src/hello world.ts" start=9 highlight=11', ''),
    { path: 'src/hello world.ts', first: 9, focus: 11 });
  assert.deepEqual(codeLocation('', '见 [改动](src/demo.ts#L9-L12)：'),
    { path: 'src/demo.ts', first: 9, last: 12 });
  assert.deepEqual(codeLocation('', '参见 `src/a.ts:7`'), { path: 'src/a.ts', first: 7 });
  assert.deepEqual(lineTarget('./src/example.js:22:4'), { path: 'src/example.js', first: 22 });
  for (const bad of ['a.ts', 'a.ts:0','a.ts:5-2','x/%2E%2E/secret:9','%2Fprivate:1','C:/docs:3',
    'https://example.com/f:7','file:///docs:4','x/.git/config:2','~/.ssh/a:2','foo%00:1','%ff:1']) {
    assert.equal(lineTarget(bad), undefined, bad);
  }
  const html = answer('```css src/style.css:9-12 {11}\na\nb\nc\nd\n```');
  assert.match(html, /src\/style.css/);
  assert.match(html, /aria-label="复制第 9–12 行"/);
  assert.match(html, /data-current="true"><button[^>]+data-line="11"/);
  assert.equal((html.match(/aria-label="定位原文件第 /g) ?? []).length, 4);
  assert.doesNotMatch(answer('```js file=src/a.js start=2\na\n```', false), /定位原文件/);
  assert.doesNotMatch(answer('```js file=src/a.js:4-7\na\n```'), /定位原文件/);
  assert.doesNotMatch(answer('```js\na\n```'), /定位原文件/);
});

test('numbered code preserves highlighting, empty lines and literal newline types without a phantom row', () => {
  const source = '/* start\r\n\r\nend */\nconst x = 1;\n';
  const tokens = highlightMarkdownCode(source, 'code.ts', true);
  const rows = codeTokenLines(tokens)!;
  assert.equal(rows.length, 4);
  assert.equal(rows.flat().map(token => token.text).join(''), source);
  assert.ok(rows[0].some(t => t.className?.includes('tok-comment')));
  assert.ok(rows[2].some(t => t.className?.includes('tok-comment')));
  assert.equal(codeTokenLines([{ text: '\n'.repeat(2001) }]), undefined);
});

import { matchSnippet, replySources } from '../src/pi/renderer/code-receipts';
import type { Message } from '../src/pi/shared';

test('a unique applied snapshot supplies the range when the model omits a path, with no cross-turn guesses', () => {
  const snippet = 'function example() {\n  return 42;\n}\n';
  const receipt: Message = { role: 'tool', id: 'write', at: 1, text: '', file: 'src/a.ts', applied: true,
    before: 'import fs;\n\n' + snippet.replace('42','21'), after: 'import fs;\r\n\r\n' + snippet };
  const answer: Message = { role: 'assistant', id: 'first', at: 2, text: '```ts\n'+snippet+'```' };
  const next: Message = { role: 'user', id: 'next', at: 3, text: '下一次对话' };
  const sources = replySources([receipt, answer, next, { ...answer, id:'last' }]);
  assert.deepEqual(matchSnippet(snippet,sources.get('first')!), {path:'src/a.ts',first:3,last:5,focus:4});
  assert.equal(sources.get('last'),undefined);
  assert.equal(replySources([{...receipt,priorWorkspace:true}, answer]).size,0);
  assert.equal(replySources([{...receipt,running:true}, answer]).size,0);
  assert.equal(matchSnippet(snippet,[receipt,{...receipt,file:'other.ts'}]),undefined);
  assert.equal(matchSnippet(snippet,[{...receipt,after:snippet+snippet}]), undefined);
});
