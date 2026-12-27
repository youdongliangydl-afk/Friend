import { useMemo, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, View } from '../shared';
import { checkEvidence, workChecks } from './work-issue-model';
import { htmlPath } from './work-preview-model';
import { isAppliedFileChange, type ChangeTurn, type DiffResult } from './workbench-diff-model';
import type { WorkbenchSelection } from './Workbench';
import { WorkMenu } from './WorkMenu';
export type WorkTool = 'files' | 'changes' | 'render' | 'checks';
const tabs = [
  ['files', 'folder', '文件'],
  ['changes', 'changes', '变更'],
  ['render', 'eye', '预览'],
  ['checks', 'check', '检查'],
] as const;

export function WorkTools({
  active,
  view,
  current,
  open,
  terminal,
  toggleTerminal,
  onListen,
  extra,
  children,
}: {
  active: boolean;
  view: View;
  current?: WorkbenchSelection;
  open: (key: WorkTool) => void;
  terminal: boolean;
  toggleTerminal: () => void;
  onListen?: () => void;
  extra: (key: 'browser' | 'activity' | 'delivery') => void;
  children: ReactNode;
}) {
  const files = useMemo(
    () => new Set(view.messages.filter(isAppliedFileChange).map((m) => m.file)).size,
    [view.messages],
  );
  if (!active) return <>{children}</>;
  const recent = workChecks(view).find((m) => m.tool === 'run_tests');
  return (
    <div className="work-dock">
      <nav aria-label="项目工作台">
        {tabs.map(([key, icon, label]) => (
          <button
            key={key}
            data-work-tool={key}
            aria-label={label}
            aria-pressed={current?.tab === key}
            onClick={() => open(key)}
            title={key === 'files' && current?.path ? '浏览项目文件' : label}
          >
            <Icon name={icon} size={15} />
            {label}
            {key === 'changes' && files > 0 && <small>{files}</small>}
            {key === 'checks' && recent?.error && !recent.running && <i aria-label="最近的项目测试有异常" />}
          </button>
        ))}
        <WorkMenu label="更多" name="更多工作台工具">
          {onListen && (
            <button onClick={onListen}>
              <Icon name="goal" size={16} />
              语音定位
            </button>
          )}
          <button data-work-tool="terminal" aria-pressed={terminal} onClick={toggleTerminal}>
            <Icon name="terminal" size={16} />
            {terminal ? '隐藏终端' : '会话终端'}
          </button>
          <button onClick={() => extra('browser')}>
            <Icon name="globe" size={16} />
            网页
          </button>
          <button onClick={() => extra('activity')}>
            <Icon name="plan" size={16} />
            进度
          </button>
          <button onClick={() => extra('delivery')}>
            <Icon name="file" size={16} />
            交付
          </button>
          <strong>最近打开的标签</strong>
          {children}
        </WorkMenu>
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
    <details className="work-output" key={event.id}>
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
  active?: WorkbenchSelection['tab'];
}

// Use the existing bounded, cached snapshot diff. Never attribute a prior
// test to the most recent edit or infer which assertion a changed line fixes.
export function WorkReview({
  view,
  turn,
  lookup,
  actions,
  grouped,
  latest = true,
}: {
  view: View;
  turn: ChangeTurn;
  lookup: (m: Message) => DiffResult | undefined;
  actions: ReviewActions;
  latest?: boolean;
  grouped?: { file: ReactNode; openFile: () => void; changes?: () => void; rewind?: () => void };
}) {
  const [details, expand] = useState(false);
  const last = turn.changes.at(-1);
  if (!last || !isAppliedFileChange(last)) return null;
  const diff = last.truncated ? undefined : lookup(last);
  const excerpt = diff && 'parts' in diff ? diff.parts.filter((p) => p.added || p.removed).slice(0, 2) : [];
  const page = turn.changes.findLast((m) => htmlPath(m.file))?.file;
  const run = latest ? workChecks(view)[0] : undefined;
  const check =
    run?.tool === 'run_tests' && view.messages.indexOf(run) > view.messages.indexOf(last)
      ? checkEvidence(view, run)
      : undefined;

  const comparison = check?.comparison;
  const result =
    check?.status === 'passed'
      ? '本次项目测试通过'
      : check?.status === 'timeout'
        ? '项目测试超时'
        : check?.problem
          ? '项目测试未通过'
          : '检查记录';
  const reason = comparison
    ? ` · 实测 ${comparison.actual.value}${comparison.actual.unit} / 目标 ${comparison.expected.operator}${comparison.expected.value}${comparison.expected.unit}`
    : check?.code
      ? ' · ' + check.code
      : '';
  if (!grouped && !check && !page && !excerpt.length) return null;
  return (
    <section
      className="work-review"
      data-work-change={grouped ? turn.id : undefined}
      aria-label={grouped ? '本轮文件与检查' : '最近一次修改与检查'}
    >
      {grouped && (
        <header className="wf-change-head">
          {grouped.file}
          <button className="wf-detail-toggle" aria-expanded={details} onClick={() => expand(!details)}>
            {details ? '收起详情' : '变更详情'} <span aria-hidden="true">{details ? '⌃' : '⌄'}</span>
          </button>
        </header>
      )}
      {!!excerpt.length && (
        <div className="work-snippet">
          {!grouped && <div title={last.file}>{last.file} · 最近改动节选</div>}
          {excerpt.map((part, i) => (
            <code key={i} data-added={part.added || undefined}>
              {part.added ? '+ ' : '− '}
              {part.value.slice(0, 300).split('\n', 1)[0]}
            </code>
          ))}
        </div>
      )}
      {grouped && details && (
        <div className="wf-file-actions">
          <button onClick={grouped.openFile}>打开文件</button>
          {grouped.changes && <button onClick={grouped.changes}>查看完整变更</button>}
          {grouped.rewind && <button onClick={grouped.rewind}>从此轮回退</button>}
        </div>
      )}
      <div className="work-review-actions">
        {grouped && !details && (
          <button className="wf-file" onClick={grouped.openFile}>
            打开文件 ↗
          </button>
        )}
        {check &&
          (actions.active === 'checks' ? (
            <span data-check={check.status}>
              {result}
              {reason}
            </span>
          ) : (
            <button onClick={actions.checks} data-check={check.status}>
              {result}
              {reason} ›
            </button>
          ))}
        {latest && page && actions.active !== 'render' && !check?.problem && (
          <button
            className="work-open-preview"
            onClick={() => actions.preview(page)}
            title="有完整快照时自动对照修改前后"
          >
            查看预览
          </button>
        )}
      </div>
    </section>
  );
}
