import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { createPiTools } from '../src/pi/tools';
import { displayMessage } from '../src/pi/engine-history';
import { buildSessionMarkdown } from '../src/pi/session-export';
import { readWidget, widgetLimit } from '../src/pi/widget';

const widget = {
  title: '转动',
  html: '<svg><circle r="10"/></svg><script>const x=1;</script>',
};
const options = { workspace: process.cwd(), generativeUI: true, widget: true };

test('widget is a separate desktop opt-in and inherits limits on show_ui', () => {
  const offered = (change: Partial<typeof options> & { allowedTools?: string[]; readFiles?: string[] }) =>
    createPiTools({ ...options, ...change }).some((tool) => tool.name === 'show_widget');
  assert(offered({}));
  for (const change of [
    { generativeUI: false },
    { widget: false },
    { allowedTools: ['read'] },
    { allowedTools: ['show_ui'] },
    { allowedTools: ['show_widget'] },
    { readFiles: ['a.md'] },
  ])
    assert(!offered(change));
});

test('widget rejects incomplete generations, embed and remote scripts and oversized input', () => {
  assert.deepEqual(readWidget(widget), widget);
  for (const html of [
    '',
    'no markup',
    '<svg>',
    '<b>x</b><script>',
    '<iframe></iframe>',
    '<script src="a.js"></script>',
    '<input type="file">',
    '<input type=password>',
    '<META http-equiv=refresh>',
    '<b>' + 'x'.repeat(widgetLimit) + '</b>',
  ])
    assert.equal(readWidget({ ...widget, html }), undefined);
});

test('a failed render cannot attach a card or claim success', async () => {
  const tool = createPiTools({
    ...options,
    verifyWidget: async () => {
      throw Error('视图初始化报错');
    },
  }).find((t) => t.name === 'show_widget')!;
  const result = await tool.execute('bad', widget, undefined, undefined, undefined as never);
  assert.equal(result.isError, true);
  assert.equal(Reflect.get(result.details as object, 'widget'), undefined);
  assert.match(JSON.stringify(result.content), /初始化报错/);
});

test('one successful receipt replays as an inline card without copying the program to the model or Markdown', async () => {
  const tool = createPiTools(options).find((t) => t.name === 'show_widget')!;
  assert(!JSON.stringify(tool.parameters).includes('summary'));
  const result = await tool.execute('draw', widget, undefined, undefined, undefined as never);
  assert.equal(result.isError, false);
  assert(!JSON.stringify(result.content).includes('<script>'));
  const entry: SessionMessageEntry = {
    type: 'message',
    id: 'receipt',
    parentId: null,
    timestamp: new Date(1).toISOString(),
    message: {
      role: 'toolResult',
      toolName: tool.name,
      toolCallId: 'draw',
      content: result.content,
      details: JSON.parse(JSON.stringify(result.details)),
      isError: false,
      timestamp: 1,
    },
  };
  const m = displayMessage(entry)!;
  assert.deepEqual(m.widget, widget);
  const md = buildSessionMarkdown('会话', [m]);
  assert.match(md, /转动/);
  assert.equal(readWidget({ ...widget, summary: '调节半径' })?.summary, '调节半径');
  assert(!md.includes('<script>'));
  assert(entry.message.role === 'toolResult');
  entry.message.isError = true;
  assert.equal(displayMessage(entry)?.widget, undefined);
  entry.message.isError = false;
  entry.message.toolName = 'read';
  assert.equal(displayMessage(entry)?.widget, undefined);
});
