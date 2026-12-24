import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_LIST_DEPTH, MAX_QUOTE_DEPTH, parseMarkdownBlocks } from '../src/renderer/markdown-blocks';
import { Markdown, markdownProjectPath } from '../src/renderer/ui';

type Links = {
  onOpenFile?(path: string): void;
  onOpenUrl?(url: string): void;
};

function render(text: string, links: Links = {}) {
  return renderToStaticMarkup(createElement(Markdown, { text, ...links }));
}

function occurrences(html: string, token: string) {
  return html.split(token).length - 1;
}

test('paragraph directly above a list without blank lines renders real list markup and bold text', () => {
  const text =
    '默认设置：\n- **时间**：每天北京时间 9:00\n- **方向**：AI Agent 的记忆机制……\n- **来源**：arXiv';
  const html = render(text);
  assert.match(html, /<p>默认设置：<\/p><div><ul>/);
  assert.equal(occurrences(html, '<ul>'), 1);
  assert.equal(occurrences(html, '<li>'), 3);
  assert.match(html, /<li><strong>时间<\/strong>：每天北京时间 9:00<\/li>/);
  assert.match(html, /<li><strong>方向<\/strong>：AI Agent 的记忆机制……<\/li>/);
  assert.match(html, /<li><strong>来源<\/strong>：arXiv<\/li>/);
  assert.equal(html.includes('- '), false);
  assert.ok(html.indexOf('<p>默认设置：</p>') < html.indexOf('<ul>'));
  assert.deepEqual(
    parseMarkdownBlocks(text).map((block) => block.kind),
    ['paragraph', 'list'],
  );
});

test('ordered, unordered and mixed lists separate from adjacent paragraphs without blank lines', () => {
  const ordered = render('步骤：\n1. 第一\n2. 第二\n3. 第三\n完成');
  assert.match(ordered, /<p>步骤：<\/p><div><ol>/);
  assert.equal(occurrences(ordered, '<li>'), 3);
  assert.match(ordered, /<\/ol><\/div><p>完成<\/p>/);
  assert.doesNotMatch(ordered, /1\. 第一|2\. 第二/);

  const switched = render('1. 有序\n- 无序\n- 另一个\n收尾');
  assert.match(switched, /<ol><li>有序<\/li><\/ol>/);
  assert.match(switched, /<ul><li>无序<\/li><li>另一个<\/li><\/ul>/);
  assert.match(switched, /<\/ul><\/div><p>收尾<\/p>/);

  const start = render('2. 从二开始\n3. 继续\n- 切换\n后续段落');
  assert.match(start, /<ol start="2"><li>从二开始<\/li><li>继续<\/li><\/ol>/);
  assert.match(start, /<ul><li>切换<\/li><\/ul>/);
  assert.match(start, /<p>后续段落<\/p>/);
});

test('nested ordered and unordered lists stay attached to their parent item', () => {
  const html = render('1. 第一\n   - 子项 A\n   - 子项 B\n2. 第二');
  assert.equal(occurrences(html, '<ol'), 1);
  assert.equal(occurrences(html, '<ul>'), 1);
  assert.match(html, /<ol><li>第一<ul><li>子项 A<\/li><li>子项 B<\/li><\/ul><\/li><li>第二<\/li><\/ol>/);

  const deep = render('- 父\n  1. 子一\n     - 孙\n  2. 子二\n- 兄弟');
  assert.equal(occurrences(deep, '<ul>'), 2);
  assert.equal(occurrences(deep, '<ol>'), 1);
  assert.match(
    deep,
    /<li>父<ol><li>子一<ul><li>孙<\/li><\/ul><\/li><li>子二<\/li><\/ol><\/li><li>兄弟<\/li>/,
  );
});

test('headings and blockquotes break adjacent paragraphs without blank lines', () => {
  const html = render('前言\n### 小标题\n正文\n> 引用一\n> 引用二\n结尾');
  assert.match(html, /<p>前言<\/p><div><h3>小标题<\/h3><\/div><p>正文<\/p><blockquote>/);
  assert.match(
    html,
    /<blockquote><div class="markdown"><p>引用一\n引用二<\/p><\/div><\/blockquote><p>结尾<\/p>/,
  );
  assert.doesNotMatch(html, /### 小标题|&gt; 引用/);

  assert.equal(
    render('## 标题\n正文'),
    '<div class="markdown"><div><div><h2>标题</h2></div><p>正文</p></div></div>',
  );

  const consecutive = render('# 一\n## 二\n### 三');
  assert.equal(occurrences(consecutive, 'class="markdown"'), 1);
  for (const [tag, label] of [
    ['h1', '一'],
    ['h2', '二'],
    ['h3', '三'],
  ]) {
    assert.equal(occurrences(consecutive, '<' + tag + '>' + label + '</' + tag + '>'), 1);
  }

  const nested = render('> 说明：\n> - **一**\n> - 二\n> > 内层');
  assert.equal(occurrences(nested, '<blockquote>'), 2);
  assert.match(nested, /<ul><li><strong>一<\/strong><\/li><li>二<\/li><\/ul>/);
  assert.match(nested, /<blockquote><div class="markdown"><p>内层<\/p><\/div><\/blockquote>/);
});

test('inline formatting and fenced code stay intact next to paragraphs without blank lines', () => {
  const text = '前文 `inline` 与 **加粗**\n```js\nconst a = 42;\n```\n后文 **结尾**';
  const html = render(text);
  assert.equal(/<p>([\s\S]*?)<\/p>/.exec(html)?.[1], '前文 <code>inline</code> 与 <strong>加粗</strong>');
  assert.match(html, /data-code-language="JavaScript"/);
  assert.match(html, /aria-label="复制代码"/);
  const code = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1];
  assert.equal(code?.replace(/<\/?span\b[^>]*>/g, ''), 'const a = 42;\n');
  assert.match(html, /<\/figure><div><p>后文 <strong>结尾<\/strong><\/p><\/div>/);
});

test('tables parse with bold cells and stop at following paragraphs and lists without blank lines', () => {
  const html = render(
    '结果：\n| 名称 | 数量 |\n| --- | --- |\n| **A** | 1 |\n| `B` | 2 |\n说明文字\n- 后续\n- 列表',
  );
  assert.match(
    html,
    /<p>结果：<\/p><div class="table-scroll"><table><thead><tr><th>名称<\/th><th>数量<\/th><\/tr><\/thead>/,
  );
  assert.match(
    html,
    /<tbody><tr><td><strong>A<\/strong><\/td><td>1<\/td><\/tr><tr><td><code>B<\/code><\/td><td>2<\/td><\/tr><\/tbody>/,
  );
  assert.match(html, /<\/table><\/div><p>说明文字<\/p><div><ul><li>后续<\/li><li>列表<\/li><\/ul><\/div>/);
  assert.doesNotMatch(html, /<td>说明文字<\/td>|<td>后续<\/td>/);

  const aligned = render('| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| a | b | c |');
  for (const [align, label, value] of [
    ['left', '左', 'a'],
    ['center', '中', 'b'],
    ['right', '右', 'c'],
  ]) {
    assert.equal(occurrences(aligned, '<th style="text-align:' + align + '">' + label + '</th>'), 1);
    assert.equal(occurrences(aligned, '<td style="text-align:' + align + '">' + value + '</td>'), 1);
  }

  const noTable = render('标题\n---\n正文\n温度\n-5 度');
  assert.doesNotMatch(noTable, /<table|<ul|<ol|<\/li>/);
  assert.match(noTable, /<p>标题\n---\n正文\n温度\n-5 度<\/p>/);
});

test('minus signs, decimals and dates are not mistaken for lists or tables', () => {
  const text = [
    '变化 -3.5% 到 +2%',
    '-5 度到 -1 度',
    '2026-12-21 周一',
    '2026/12/21 记录',
    '2026.12.21 记录',
    '1.5 倍',
    '--flag 参数',
  ].join('\n');
  const html = render(text);
  assert.doesNotMatch(html, /<ul|<ol|<li|<table/);
  assert.equal(occurrences(html, '<p>'), 1);
  assert.deepEqual(
    parseMarkdownBlocks(text).map((block) => block.kind),
    ['paragraph'],
  );
  assert.deepEqual(
    parseMarkdownBlocks('2026-12-21\n1.5 倍\n-2').map((block) => block.kind),
    ['paragraph'],
  );
});

test('block parsing keeps raw HTML escaped and URL/workspace link checks unchanged in lists and tables', () => {
  const html = render(
    [
      '说明：',
      '- <img src=x onerror=alert(1)> [guide](docs/guide.md:3)',
      '- [外链](https://example.com/a) [坏链](javascript:alert(1)) [文件](file:///etc/passwd)',
      '- [越界](../secret.txt) [协议相对](//evil.example/x) [脚本](javascript%3Aalert(1))',
      '| 列 | 值 |',
      '| --- | --- |',
      '| <script>alert(1)</script> | [本地](docs/a.md) |',
    ].join('\n'),
    { onOpenFile() {}, onOpenUrl() {} },
  );
  assert.doesNotMatch(html, /<script|<img/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(occurrences(html, '<a '), 3);
  assert.match(html, /<a href="#" title="docs\/guide\.md:3">guide<\/a>/);
  assert.match(html, /<a href="#" title="docs\/a\.md">本地<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a">外链<\/a>/);
  assert.doesNotMatch(html, /href="(?:javascript|file):|href="\/\//i);
  assert.match(html, /<span>越界<\/span>/);
  assert.match(html, /<span>坏链<\/span>/);
  assert.match(html, /<span>协议相对<\/span>/);
  assert.equal(occurrences(html, '<table>'), 1);
  assert.match(html, /<td>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/td>/);
});

test('deep quote and list nesting is capped without recursion blowups', { timeout: 10_000 }, () => {
  const quote = render('> '.repeat(400) + '深层内容');
  assert.equal(occurrences(quote, '<blockquote>'), MAX_QUOTE_DEPTH);
  assert.match(quote, /深层内容/);

  const lines = Array.from({ length: 80 }, (_, i) => '  '.repeat(i) + '- 层' + i);
  const nested = render(lines.join('\n'));
  assert.equal(occurrences(nested, '<ul>'), MAX_LIST_DEPTH);
  assert.match(nested, /层0/);
  assert.match(nested, /层79/);
});

test('CRLF and blank-line separated blocks keep rendering lists, headings and paragraphs', () => {
  const crlf = render('默认设置：\r\n- **时间**：9:00\r\n- **方向**：记忆\r\n');
  assert.equal(occurrences(crlf, '<li>'), 2);
  assert.match(crlf, /<p>默认设置：<\/p><div><ul>/);

  const blank = render('- 一\n- 二\n\n段落\n\n- 三');
  assert.equal(occurrences(blank, '<ul>'), 2);
  assert.match(blank, /<p>段落<\/p>/);
});

test('project paths reject traversal, absolute paths, encoded protocols and malformed escapes', () => {
  assert.equal(markdownProjectPath('./docs/a%20b.md:12:4'), 'docs/a b.md');
  assert.equal(markdownProjectPath('docs/a.md:3'), 'docs/a.md');
  for (const href of [
    '../secret',
    'docs/../secret',
    '%2e%2e/secret',
    '/etc/passwd',
    '%2fetc/passwd',
    '//host/x',
    'C:%5csecret',
    'file%3A%2F%2F%2Fetc',
    'javascript%3Aalert(1)',
    'docs%5c..%5csecret',
    'docs/a?x=1',
    'docs/%00x',
    'docs/%zz',
  ]) {
    assert.equal(markdownProjectPath(href), undefined, href);
  }
});
