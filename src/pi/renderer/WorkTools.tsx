import { useMemo, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, View } from '../shared';
import { checkEvidence, workChecks } from './work-issue-model';
import { htmlPath } from './work-preview-model';
import { isAppliedFileChange, type ChangeTurn, type DiffResult } from './workbench-diff-model';
import type { WorkbenchSelection } from './Workbench';

export type WorkTool = 'files' | 'changes' | 'render' | 'checks';
const tabs = [
  ['files', 'folder', '文件'],
  ['changes', 'changes', '变更'],
  ['render', 'eye', '预览'],
  ['checks', 'check', '检查'],
] as const;

export function WorkTools({
  view,
  current,
  open,
  terminal,
  toggleTerminal,
  children,
}: {
  view: View;
  current?: WorkbenchSelection;
  open: (key: WorkTool) => void;
  terminal: boolean;
  toggleTerminal: () => void;
  children: ReactNode;
}) {
  const files = useMemo(
    () => new Set(view.messages.filter(isAppliedFileChange).map((m) => m.file)).size,
    [view.messages],
  );
  const recent = view.messages.findLast(
    (m) => m.role === 'tool' && !m.priorWorkspace && m.tool === 'run_tests',
  );
  return (
    <div className="work-nav">
      {children}
      <nav aria-label="项目工作台">
        {tabs.map(([key, icon, label]) => (
          <button
            key={key}
            data-work-tool={key}
            aria-label={label}
            aria-pressed={current?.tab === key}
            title={
              key === 'checks'
                ? '检查记录与问题定位'
                : key === 'render'
                  ? '预览项目 HTML，核对修改前后'
                  : label
            }
            onClick={() => open(key)}
          >
            <Icon name={icon} size={15} />
            <span>{label}</span>
            {key === 'changes' && files > 0 && <small>{files}</small>}
            {key === 'checks' && recent?.error && !recent.running && (
              <i aria-label="最近一次项目测试有异常" />
            )}
          </button>
        ))}
        <button
          data-work-tool="terminal"
          aria-label="会话终端"
          title="切换会话终端"
          aria-pressed={terminal}
          onClick={toggleTerminal}
        >
          <Icon name="terminal" size={15} />
          <span>终端</span>
        </button>
      </nav>
    </div>
  );
}

// Read-only output from the selected session. Opening it never starts a shell.
export function WorkOutput({ view, onTrace }: { view: View; onTrace: (id: string) => void }) {
  const event = view.messages.findLast(
    (m) => m.role === 'tool' && !m.priorWorkspace && (m.tool === 'run_tests' || m.tool === 'run_shell'),
  );
  if (!event) return null;
  let text = event.text;
  if (text.startsWith('{') && text.length < 200000) {
    try {
      const log = JSON.parse(text);
      const parts = [log?.output, log?.stdout, log?.stderr].filter((p) => typeof p === 'string');
      if (parts.length) text = parts.join('\n');
    } catch {
      /* Keep raw output when it is not a tool envelope. */
    }
  }
  return (
    <details className="work-output" open key={event.id}>
      <summary>
        <Icon name="terminal" size={14} />
        {event.tool === 'run_tests' ? '最近的项目测试' : '最近的终端记录'}
        <span>
          {event.running
            ? '执行中'
            : event.error
              ? '有异常'
              : typeof event.exitCode === 'number'
                ? '退出码 ' + event.exitCode
                : '查看输出'}
        </span>
      </summary>
      <pre>
        {event.command && event.command + '\n'}
        {text.slice(0, 12000)}
        {text.length > 12000 && '\n…请查看完整轨迹'}
      </pre>
      <button onClick={() => onTrace(event.entryId ?? event.id)}>在轨迹中查看</button>
    </details>
  );
}

export interface ReviewActions {
  preview: (path: string) => void;
  checks: () => void;
  locate: (path: string, line?: number) => void;
}

// Use the existing bounded, cached snapshot diff. Never attribute a prior
// test to the most recent edit or infer which assertion a changed line fixes.
export function WorkReview({
  view,
  turn,
  lookup,
  actions,
}: {
  view: View;
  turn: ChangeTurn;
  lookup: (m: Message) => DiffResult | undefined;
  actions: ReviewActions;
}) {
  const last = turn.changes.at(-1);
  if (!last || !isAppliedFileChange(last)) return null;
  const diff = last.truncated ? undefined : lookup(last);
  const excerpt = diff && 'parts' in diff ? diff.parts.filter((p) => p.added || p.removed).slice(0, 2) : [];
  const page = turn.changes.findLast((m) => htmlPath(m.file))?.file;
  const run = workChecks(view)[0];
  const check =
    run?.tool === 'run_tests' && view.messages.indexOf(run) > view.messages.indexOf(last)
      ? checkEvidence(view, run)
      : undefined;
  const location = check?.locations[0];
  const comparison = check?.comparison;
  if (!check && !page && !excerpt.length) return null;
  return (
    <section className="work-review" aria-label="最近一次修改与检查">
      {!!excerpt.length && (
        <div className="work-snippet">
          <div title={last.file}>{last.file} · 最近改动节选</div>
          {excerpt.map((part, i) => (
            <code key={i} data-added={part.added || undefined}>
              {part.added ? '+ ' : '− '}
              {part.value.slice(0, 300).split('\n', 1)[0]}
            </code>
          ))}
        </div>
      )}
      <div className="work-review-actions">
        {check && (
          <button onClick={actions.checks} data-check={check.status}>
            {check.status === 'passed' ? '本次项目测试通过' : check.problem ? '项目测试异常' : '检查记录'}
            {comparison &&
              ` · 实际 ${comparison.actual.value}${comparison.actual.unit}，预期 ${comparison.expected.operator}${comparison.expected.value}${comparison.expected.unit}`}{' '}
            ›
          </button>
        )}
        {page && (
          <button
            className="work-open-preview"
            onClick={() => actions.preview(page)}
            title="有完整快照时自动对照修改前后"
          >
            查看预览
          </button>
        )}
        {location && <button onClick={() => actions.locate(location.path, location.line)}>定位代码</button>}
      </div>
    </section>
  );
}
