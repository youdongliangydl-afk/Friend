import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSessionMarkdown, closeUnclosedFence, sessionExportFilename } from '../src/pi/session-export';
import type { Message } from '../src/pi/shared';

const at = Date.UTC(2026, 11, 23, 12, 0);
let nextId = 0;
const message = (role: Message['role'], text: string, extra: Partial<Message> = {}) =>
  ({ id: 'm' + nextId++, role, text, at, ...extra }) as Message;

test('session export keeps the visible user and assistant text with sources', () => {
  const markdown = buildSessionMarkdown(
    '论文速读与周报',
    [
      message('user', '请读取论文。'),
      message('assistant', '', { error: false }),
      message('tool', 'raw receipt', { tool: 'read' }),
      message('assistant', '先看摘要。', {
        sources: [{ title: 'Attention [v7]', url: 'https://arxiv.org/abs/1706.03762' }],
      }),
      message('user', 'Next?'),
    ],
    new Date(2026, 11, 23, 20, 0, 0),
  );
  assert.match(markdown, /^# 论文速读与周报/);
  assert.ok(markdown.includes('## 用户\n\n请读取论文。'));
  assert.ok(markdown.includes('## 助手\n\n先看摘要。'));
  assert.ok(markdown.includes('来源：\n- [Attention \\[v7\\]](https://arxiv.org/abs/1706.03762)'));
  assert.ok(markdown.includes('\n\n---\n\n'));
  assert.ok(markdown.includes('工具调用 1 次'));
  assert.ok(!markdown.includes('raw receipt'));
  assert.ok(markdown.indexOf('请读取论文。') < markdown.indexOf('先看摘要。'));
  assert.ok(markdown.indexOf('先看摘要。') < markdown.indexOf('Next?'));
});

test('session export has a fallback for an empty conversation and a safe filename', () => {
  const markdown = buildSessionMarkdown('', []);
  assert.match(markdown, /^# 未命名会话/);
  assert.ok(markdown.includes('没有可导出的对话文字'));
  assert.equal(sessionExportFilename('a/b:c*? "名字". '), 'a b c 名字.md');
  assert.equal(sessionExportFilename(''), 'Friend 会话.md');
  assert.equal(sessionExportFilename('x'.repeat(200)).length, 63);
});

test('session export lists attachment names in order for text-less user messages without inlining content', () => {
  const markdown = buildSessionMarkdown(
    '附件导出',
    [
      message('user', '', {
        materials: [
          { name: 'scan[1].png', image: 'data:image/png;base64,AAAA' },
          { name: 'report.pdf', text: 'SECRET PDF EXTRACT' },
          { name: 'brief.docx', text: 'SECRET OFFICE EXTRACT' },
          { name: 'notes.txt', text: 'SECRET TEXT FILE' },
        ],
      }),
      message('assistant', '已查看附件。'),
    ],
    new Date(2026, 11, 23, 20, 0, 0),
  );
  assert.ok(
    markdown.includes(
      '## 用户\n\n附件：\n- `scan[1].png`（图片）\n- `report.pdf`（文本）\n- `brief.docx`（文本）\n- `notes.txt`（文本）',
    ),
  );
  assert.equal(markdown.match(/## 用户/g)?.length, 1);
  assert.ok(markdown.includes('## 助手\n\n已查看附件。'));
  assert.ok(!markdown.includes('SECRET PDF EXTRACT'));
  assert.ok(!markdown.includes('SECRET OFFICE EXTRACT'));
  assert.ok(!markdown.includes('SECRET TEXT FILE'));
  assert.ok(!markdown.includes('base64'));
});

test('session export keeps the user text before its attachment list', () => {
  const markdown = buildSessionMarkdown('混合导出', [
    message('user', '请先看图片。', { materials: [{ name: 'a.png', image: 'data:image/png;base64,AAAA' }] }),
    message('user', '   ', { materials: [{ name: 'b.txt', text: 'hidden body' }] }),
  ]);
  assert.ok(
    markdown.includes('## 用户\n\n请先看图片。\n\n附件：\n- `a.png`（图片）'),
  );
  assert.ok(markdown.includes('## 用户\n\n附件：\n- `b.txt`（文本）'));
  assert.ok(!markdown.includes('hidden body'));
});

test('session export closes an unclosed assistant fence before following sections and sources', () => {
  const md = buildSessionMarkdown(
    '围栏导出',
    [
      message('assistant', '检查：\n```js\nconst x = 1;', {
        sources: [{ title: 'Docs', url: 'https://example.com/doc' }],
      }),
      message('user', '继续'),
    ],
    new Date(2026, 11, 23, 20, 0, 0),
  );
  assert.ok(
    md.includes(
      '## 助手\n\n检查：\n```js\nconst x = 1;\n```\n来源：\n- [Docs](https://example.com/doc)\n\n---\n\n## 用户\n\n继续',
    ),
  );
  assert.equal(md.match(/```/g)?.length, 2);
});

test('session export closes an unclosed user fence before its attachment list and next section', () => {
  const md = buildSessionMarkdown('围栏附件', [
    message('user', '查看代码：\n```python\nprint(1)', {
      materials: [{ name: 'a.png', image: 'data:image/png;base64,AAAA' }],
    }),
    message('assistant', '收到'),
  ]);
  assert.ok(
    md.includes(
      '## 用户\n\n查看代码：\n```python\nprint(1)\n```\n\n附件：\n- `a.png`（图片）\n\n---\n\n## 助手\n\n收到',
    ),
  );
  assert.ok(!md.includes('base64'));
});

test('fence closure follows CommonMark char/length rules and leaves valid blocks unchanged', () => {
  assert.equal(closeUnclosedFence('plain text'), 'plain text');
  assert.equal(closeUnclosedFence('```js\nx\n```'), '```js\nx\n```');
  assert.equal(closeUnclosedFence('~~~\nx'), '~~~\nx\n~~~');
  assert.equal(closeUnclosedFence('````md\n```js\nx'), '````md\n```js\nx\n````');
  assert.equal(closeUnclosedFence('使用 ```code``` 即可'), '使用 ```code``` 即可');
  assert.equal(closeUnclosedFence('   ```ts\nlet x=1'), '   ```ts\nlet x=1\n```');
  assert.equal(closeUnclosedFence('    ```ts\nnot a fence'), '    ```ts\nnot a fence');
  assert.equal(closeUnclosedFence('````foo`bar\nx'), '````foo`bar\nx');
  assert.equal(closeUnclosedFence('~~~\na\n~~~'), '~~~\na\n~~~');
});

test('fence closure handles CRLF and only closes top-level code blocks', () => {
  assert.equal(closeUnclosedFence('```js\r\nconst x = 1;\r\n```'), '```js\r\nconst x = 1;\r\n```');
  assert.equal(closeUnclosedFence('```js\r\nx'), '```js\r\nx\r\n```');
  const list = '- 步骤\n  ```js\n  const x = 1;';
  assert.equal(closeUnclosedFence(list), list);
  const html = '<pre>\n```\nx\n</pre>\ntext';
  assert.equal(closeUnclosedFence(html), html);
  const blockquote = '> ```js\n> x';
  assert.equal(closeUnclosedFence(blockquote), blockquote);
});

test('a fence with Unicode whitespace after it is not a valid closer', () => {
  const text = '```js\nx\n```\u00a0\n\nNEXT';
  assert.equal(closeUnclosedFence(text), text + '\n```');
  assert.equal(closeUnclosedFence('```js\nx\n``` \t\n```'), '```js\nx\n``` \t\n```\n```');
});
