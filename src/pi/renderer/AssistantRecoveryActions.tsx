import { useRef, useState } from 'react';
import type { Session, Task } from '../shared';
import { desktopPrefs } from '../preferences';
import type { Act } from './Conversation';
import { recoveryOperationAllowed, type RecoveryOperation } from './assistant-desk';

// Chat alerts and workbench controls refer to the same task. Guard both surfaces and
// re-read its actual state before submitting a confirmed operation.
const processingTasks = new Set<string>();
const recoveryOperationLabel = (task: Task, operation: RecoveryOperation) =>
  operation === 'retry'
    ? task.schedule
      ? '手动补跑'
      : '重试任务'
    : operation === 'reviewAgain'
      ? '恢复核验'
      : operation === 'quotaCancel'
        ? '取消等待'
        : '取消任务';

function recoveryKey(task: Task, session?: Session) {
  return JSON.stringify([
    task.sessionId,
    task.status,
    task.reviewInterrupted,
    task.delegationId,
    task.runs[0]?.id,
    session?.status,
    session?.quota,
  ]);
}

export function RecoveryOperationButton({
  task,
  session,
  operation,
  act,
  disabled = false,
}: {
  task: Task;
  session?: Session;
  operation: RecoveryOperation;
  act: Act;
  disabled?: boolean;
}) {
  const [confirmation, setConfirmation] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitted = useRef<string | undefined>(undefined);
  const key = recoveryKey(task, session);
  const confirming = confirmation === key;
  const label = recoveryOperationLabel(task, operation);
  const allowed = recoveryOperationAllowed(task, session, operation);
  const unavailable = disabled || busy || !allowed || submitted.current === key;
  async function perform() {
    if (unavailable || processingTasks.has(task.id)) return;
    processingTasks.add(task.id);
    setBusy(true);
    setError('');
    try {
      const latest = await window.friendPi.snapshot();
      const current = latest.tasks.find((item) => item.id === task.id);
      const source = latest.sessions.find((item) => item.id === current?.sessionId);
      if (
        !desktopPrefs(latest.settings).assistantEnabled ||
        !current ||
        recoveryKey(current, source) !== key ||
        !recoveryOperationAllowed(current, source, operation)
      )
        throw Error('任务状态已变化，请查看当前状态后再操作。');
      await act(
        operation === 'quotaCancel'
          ? { type: 'quota', id: task.sessionId, op: 'cancel', token: session?.quota?.token }
          : { type: 'task', taskId: task.id, op: operation },
      );
      submitted.current = key;
      setConfirmation(undefined);
    } catch (reason) {
      setError(
        (reason instanceof Error ? reason.message : String(reason)).replace(
          /^Error invoking remote method '[^']+': Error: /,
          '',
        ),
      );
      setConfirmation(undefined);
    } finally {
      processingTasks.delete(task.id);
      setBusy(false);
    }
  }
  return (
    <div className="pia-recovery-operation">
      <button
        className={'pi-button' + (operation === 'cancel' ? ' pia-destructive' : '')}
        disabled={unavailable}
        onClick={() => {
          setError('');
          if (operation === 'reviewAgain') void perform();
          else setConfirmation(key);
        }}
      >
        {label}
      </button>
      {confirming && (
        <div className="pia-confirm">
          <p>
            {operation === 'quotaCancel'
              ? `确认取消「${task.title}」本次额度等待？已有会话、文件和日程保留。`
              : operation === 'cancel'
                ? `确认取消「${task.title}」及后续执行计划？已有会话和文件保留。`
                : `确认在「${task.title}」原会话${task.schedule ? '补跑一次' : '重试一次'}？已有交付和执行记录保留，请先核实是否存在已完成的外部操作。`}
          </p>
          <div className="pia-actions">
            <button className="pi-button" disabled={busy} onClick={() => setConfirmation(undefined)}>
              返回
            </button>
            <button
              className={'pi-button ' + (operation === 'cancel' ? 'pia-destructive' : 'pi-primary')}
              disabled={unavailable}
              onClick={() => void perform()}
            >
              {operation === 'cancel' ? '确认取消' : `确认${label}`}
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="pia-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
