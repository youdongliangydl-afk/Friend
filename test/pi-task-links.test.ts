import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { relatedTasks, renderTaskMention } from '../src/pi/renderer/TaskLinks';
import { Markdown } from '../src/renderer/ui';
import type { Message, Task } from '../src/pi/shared';

const first = { id: 'plan', title: '月报', sessionId: 'one' } as Task,
  second = { id: 'audit', title: '月报校验', sessionId: 'two' } as Task;
const tools = (task: Task, extra: Partial<Message> = {}): Message => ({
  id: 'tool-' + task.id,
  at: 1,
  role: 'tool',
  tool: 'task_create',
  text: JSON.stringify({ taskId: task.id, sessionId: task.sessionId }),
  ...extra,
});
const answer: Message = { role: 'assistant', id: 'answer', at: 2, text: '结果已收到' };
test('task links bind only valid tool and session receipts to the immediate reply', () => {
  const valid = relatedTasks(
    [tools(first), tools(second), tools(first), answer, { ...answer, id: 'later' }],
    [first, second],
  );
  assert.deepEqual(valid.get(answer.id), [first, second]);
  assert.equal(valid.has('later'), false);
  for (const receipt of [
    tools(first, { role: 'user' }),
    tools(first, { error: true }),
    tools(first, { tool: 'read' }),
    tools(first, { running: true }),
    tools(first, { text: '{' }),
    tools({ ...first, sessionId: 'someone-else' }),
  ]) {
    assert.equal(relatedTasks([receipt, answer], [first]).size, 0);
  }
  assert.equal(relatedTasks([tools(first), { ...answer, role: 'user' }, answer], [first]).size, 0);
  assert.equal(relatedTasks([tools(first), answer], []).size, 0);
});
test('inline task navigation preserves Markdown and rejects ambiguous labels', () => {
  const render = (titles: Task[]) =>
    renderToStaticMarkup(
      createElement(Markdown, {
        text: '**月报校验**，月报。 `月报` [月报](https://example.org)\n\n```txt\n月报\n```',
        onOpenUrl: () => {},
        renderText: (value) => renderTaskMention(value, titles, () => {}),
      }),
    );
  const html = render([first, second]);
  assert.equal(html.match(/class="pia-inline-task"/g)?.length, 2);
  assert.match(html, /title="打开任务对话 · 月报校验"/);
  assert.match(html, /<code>月报<\/code>/);
  assert.match(html, /href="https:\/\/example.org/);
  assert.doesNotMatch(
    render([first, { ...first, id: 'same', sessionId: 'other' }]),
    /class="pia-inline-task"/,
  );
});
