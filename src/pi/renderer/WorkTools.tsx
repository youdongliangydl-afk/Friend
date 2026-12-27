import { useMemo, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { View } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';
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
  const text = event.text;
  return (
    <details className="work-output">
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
      <button onClick={() => onTrace(event.id)}>在轨迹中查看</button>
    </details>
  );
}
