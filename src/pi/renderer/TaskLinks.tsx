import type { ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, Task } from '../shared';

const singleTaskReceipts = new Set([
  'task_create',
  'task_schedule_new',
  'task_schedule',
  'task_run_once',
  'task_continue',
  'task_answer',
  'task_control',
  'task_review',
  'task_inspect',
]);

// Only a completed Pi tool receipt with a matching local session can attach a task.
// The displayed text, including any tool-shaped JSON in a message, cannot create actions.
export function relatedTasks(messages: Message[], tasks: Task[]) {
  const index = new Map(tasks.map((task) => [task.id, task]));
  const byResponse = new Map<string, Task[]>();
  const pending = new Map<string, Task>();
  for (const message of messages) {
    if (message.role === 'user') {
      pending.clear();
      continue;
    }
    if (message.role === 'assistant') {
      if (!message.running && message.text.trim()) {
        if (!message.error && pending.size) byResponse.set(message.id, [...pending.values()]);
        pending.clear();
      }
      continue;
    }
    if (message.error || message.running || !singleTaskReceipts.has(message.tool ?? '')) continue;
    try {
      const receipt = JSON.parse(message.text);
      const task = index.get(receipt?.taskId);
      if (task && task.sessionId === receipt.sessionId) pending.set(task.id, task);
    } catch {
      /* Truncated or unrecognized receipts remain plain text. */
    }
  }
  return byResponse;
}

// Title decoration is local to plain text in this one reply. Markdown links, code,
// images and references in unrelated user turns retain their normal behavior.
export function renderTaskMention(
  text: string,
  tasks: Task[] | undefined,
  open: (task: Task) => void,
  quote?: (task: Task) => void,
): ReactNode {
  if (!tasks?.length || !text) return text;
  const candidates = tasks.filter(
    (task) =>
      task.title.trim().length >= 2 && tasks.every((other) => other === task || other.title !== task.title),
  );
  const pieces: ReactNode[] = [];
  let pos = 0;
  while (pos < text.length) {
    let at = text.length;
    let best: Task | undefined;
    for (const task of candidates) {
      const index = text.indexOf(task.title, pos);
      if (index >= 0 && (index < at || (index === at && task.title.length > (best?.title.length ?? 0)))) {
        at = index;
        best = task;
      }
    }
    if (!best) break;
    if (at > pos) pieces.push(text.slice(pos, at));
    const match = best;
    const single = tasks.length === 1 && !!quote;
    pieces.push(
      <span key={at} className="pia-mention">
        <button
          className="pia-inline-task"
          data-task-id={match.id}
          aria-label={single ? '打开任务对话 ' + match.title : undefined}
          title={'打开任务对话 · ' + match.title}
          onClick={() => open(match)}
        >
          <Icon name="chat" size={14} />
          {match.title}
        </button>
        {single && (
          <button
            className="pia-quote-mention"
            aria-label={'向助理引用 ' + match.title}
            title="引用此任务"
            onClick={() => quote(match)}
          >
            <Icon name="reply" size={13} />
          </button>
        )}
      </span>,
    );
    pos = at + match.title.length;
  }
  if (!pos) return text;
  if (pos < text.length) pieces.push(text.slice(pos));
  return pieces;
}

export function RelatedTasks({
  tasks,
  open,
  quote,
}: {
  tasks: Task[];
  open: (task: Task) => void;
  quote: (task: Task) => void;
}) {
  const items = tasks.map((task) => (
    <div key={task.id} className="pia-related-item" data-task-id={task.id}>
      <button
        aria-label={'打开任务对话 ' + task.title}
        title={task.title + ' · 打开任务对话'}
        onClick={() => open(task)}
      >
        <Icon name="chat" size={14} />
        <span>{task.title}</span>
      </button>
      <button aria-label={'向助理引用 ' + task.title} title="引用此任务" onClick={() => quote(task)}>
        <Icon name="reply" size={14} />
      </button>
    </div>
  ));
  if (tasks.length === 1)
    return (
      <div className="pia-related pia-single-related" aria-label="相关任务">
        {items}
      </div>
    );
  return (
    <details className="pia-related-group">
      <summary>相关任务（{tasks.length}）</summary>
      <div className="pia-related" aria-label="相关任务">
        {items}
      </div>
    </details>
  );
}
