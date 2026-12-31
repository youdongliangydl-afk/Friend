import { useState } from 'react';
import { GOAL_STALL_ROUNDS, type GoalAction, type Session } from '../shared';
import { toolName } from '../tool-labels';
import type { Act } from './Conversation';
import { Icon } from '../../renderer/Icons';
import { stalled } from './goal-stall';
import './goal-panel.css';

const labels = { active: '执行中', paused: '已暂停', blocked: '受阻', completed: '已完成' };
function subtaskLabel(status: string) {
  const value = status.toLowerCase();
  if (['completed', 'done', 'idle', 'success'].includes(value)) return '已有结果';
  if (/fail|error|reject|cancel|timeout|abort/.test(value)) return '需核对失败';
  if (/wait|question|block/.test(value)) return '等待处理';
  if (/claim|running|progress|active|working/.test(value)) return '处理中';
  return '待继续';
}

export function GoalPanel({
  session,
  act,
  busy,
  onError,
  sessions,
  onSelectSession,
}: {
  session: Session;
  act: Act;
  busy: boolean;
  onError: (message: string) => void;
  sessions?: Session[];
  onSelectSession?: (id: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const goal = session.goal;
  if (!goal)
    return (
      <div className="pi-goal-panel">
        发送文字设定目标。有新工具依据时持续续作，连续 {GOAL_STALL_ROUNDS} 轮无新增时暂停，重启后手动继续。
      </div>
    );
  const active = goal.status === 'active';
  const showStall = stalled(goal) && draft === undefined;
  const checkpoint = goal.checkpoint;
  const plan = checkpoint?.plan;
  const planDone = plan?.steps.filter((step) => step.status === 'completed').length ?? 0;
  const remainingSteps = plan?.steps.filter((step) => step.status !== 'completed') ?? [];
  const nextStep = remainingSteps.find((step) => step.status === 'in_progress') ?? remainingSteps[0];
  const subtasks = checkpoint?.subtasks ?? [];
  const subtaskTotal = checkpoint?.subtaskTotal ?? subtasks.length;
  const subtaskDone =
    checkpoint?.subtaskDone ?? subtasks.filter((task) => subtaskLabel(task.status) === '已有结果').length;
  const pendingSubtasks = subtasks.filter((task) => subtaskLabel(task.status) !== '已有结果');
  const childFor = (id: string) =>
    sessions?.find(
      (candidate) =>
        candidate.id === id &&
        candidate.parentId === session.id &&
        (candidate.workspace === session.workspace || !!candidate.delegationWorktreeName) &&
        candidate.isChild === true &&
        !candidate.archived,
    );
  const run = async (op: GoalAction['op']) => {
    setSaving(true);
    try {
      await act({ type: 'sessionGoal', id: session.id, version: goal.version, op, objective: draft });
      setDraft(undefined);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="pi-goal-panel" aria-label="会话目标" data-stalled={showStall || undefined}>
      {showStall ? (
        <>
          <div className="stall-title">
            <strong>没有新的可核验结果，已自动暂停</strong>
            <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {checkpoint?.issues?.length ? '待处理问题 ' + checkpoint.issues.length + ' 项' : '进度详情'}
            </button>
            <details>
              <summary>更多</summary>
              <button type="button" disabled={busy || saving} title="保留历史对话"
                onClick={() => void run('clear')}>清除目标</button>
            </details>
          </div>
          <div className="stall-content">
            <b>{goal.objective}</b>
            <div>首次执行 1 次　+　续作 {goal.attempts} 次　=　<b>共 {goal.attempts + 1} 轮</b></div>
            <div className="stall-actions">
              <span>{goal.unchanged !== goal.attempts + 1 && '最近 ' + goal.unchanged + ' 轮无新增。'}建议先核对进度或编辑目标。</span>
              <button type="button" disabled={busy || saving || !!session.quota}
                onClick={() => void run('resume')}>确认继续</button>
              <button type="button" disabled={busy || saving} onClick={() => setDraft(goal.objective)}>
                <Icon name="compose" size={14} /> 编辑目标
              </button>
            </div>
          </div>
        </>
      ) : (
      <div className="pi-goal-row">
        <strong>{session.status === 'waiting' && active ? '等待确认' : labels[goal.status]}</strong>
        <button
          type="button"
          className="pi-goal-title"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          title="展开目标与核验详情"
        >
          {goal.objective}
        </button>
        <span>
          本次续作 {goal.attempts} 次
          {active && !!goal.unchanged && (
            <>
              {' '}
              · 无新增 {goal.unchanged}/{GOAL_STALL_ROUNDS} 轮
            </>
          )}
        </span>
        {active ? (
          <button type="button" disabled={saving} onClick={() => void run('pause')}>
            暂停目标
          </button>
        ) : draft !== undefined ? (
          <>
            <button type="button" disabled={saving} onClick={() => setDraft(undefined)}>
              取消
            </button>
            <button type="button" disabled={busy || saving || !draft.trim()} onClick={() => void run('edit')}>
              保存目标
            </button>
          </>
        ) : (
          <>
            {goal.status !== 'completed' && (
              <button
                type="button"
                disabled={busy || saving || !!session.quota}
                onClick={() => void run('resume')}
              >
                继续目标
              </button>
            )}
            <button type="button" disabled={busy || saving} onClick={() => setDraft(goal.objective)}>
              编辑目标
            </button>
            <button
              type="button"
              disabled={busy || saving}
              onClick={() => void run('clear')}
              title="保留历史对话"
            >
              清除目标
            </button>
          </>
        )}
      </div>
      )}
      {draft === undefined && (!showStall || expanded) && (plan || subtaskTotal > 0) && (
        <div className="pi-goal-current" aria-label="当前进展">
          {plan && (
            <span>
              计划 {planDone}/{plan.steps.length} · 剩余 {remainingSteps.length} 步
            </span>
          )}
          {subtaskTotal > 0 && (
            <span>
              子任务已有结果 {subtaskDone}/{subtaskTotal}
            </span>
          )}
          {nextStep && (
            <span className="pi-goal-next" title={nextStep.text}>
              {nextStep.status === 'in_progress' ? '当前' : '下一步'}：{nextStep.text}
            </span>
          )}
        </div>
      )}
      {draft !== undefined ? (
        <textarea
          aria-label="修改目标"
          rows={3}
          maxLength={180000}
          value={draft}
          placeholder="保存后将保持暂停，点击继续目标开始执行。"
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      ) : (
        <>
          {!showStall && expanded && <p>{goal.objective}</p>}
          {expanded && plan && (
            <section aria-label="执行计划与剩余步骤">
              <ol className="pi-goal-ledger" aria-label="执行计划">
                {plan.steps.map((step) => (
                  <li key={step.id} className={step.status === 'completed' ? 'pi-goal-done' : undefined}>
                    <span>
                      {step.status === 'completed'
                        ? '已完成'
                        : step.status === 'in_progress'
                          ? '执行中'
                          : '待执行'}
                    </span>
                    {step.text}
                  </li>
                ))}
              </ol>
            </section>
          )}
          {expanded && !!checkpoint?.issues?.length && (
            <section aria-label="需要处理的问题">
              <p className="pi-goal-heading">需要处理</p>
              <ul className="pi-goal-ledger">
                {checkpoint.issues.map((issue, index) => (
                  <li key={issue.kind + '-' + index}>
                    <span>{issue.kind === 'unknown_write' ? '需核实' : '待处理'}</span>
                    {issue.text}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {expanded && !!pendingSubtasks.length && (
            <section aria-label="需要处理的子任务">
              <p className="pi-goal-heading">子任务继续与核对（完成仅表示已有结果，仍须验收）</p>
              <ul className="pi-goal-ledger">
                {pendingSubtasks.map((task) => {
                  const child = childFor(task.id);
                  return (
                    <li key={task.id}>
                      <span>{subtaskLabel(task.status)}</span>
                      {child && onSelectSession ? (
                        <button
                          type="button"
                          className="pi-goal-child"
                          title="打开直属子会话"
                          onClick={() => onSelectSession(child.id)}
                        >
                          {child.title.trim() || '未命名子会话'}
                          {child.workspace !== session.workspace && child.delegationWorktreeName &&
                            <code className="pwb-overview-tree">{child.delegationWorktreeName}</code>}
                        </button>
                      ) : (
                        <span className="pi-goal-unlinked">子会话当前不可打开</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {expanded && !!checkpoint?.recent?.length && (
            <section aria-label="最近进展">
              <p className="pi-goal-heading">最近进展</p>
              <ol className="pi-goal-ledger">
                {checkpoint.recent.map((item, index) => (
                  <li key={item.entryId + '-' + index}>
                    <span>{item.batch ? '批量读取' : toolName(item.tool)}</span>
                    {item.batch ? (
                      <>
                        <code>
                          {item.batch.first}
                          {item.batch.total > 1 ? ' 等' : ''}
                        </code>
                        <small>
                          {item.batch.succeeded}/{item.batch.total} 成功
                          {item.batch.cached ? ' · 复用 ' + item.batch.cached : ''}
                        </small>
                      </>
                    ) : (
                      (item.file ?? (item.child ? (childFor(item.child)?.title ?? '子任务回执') : '已记录'))
                    )}
                  </li>
                ))}
              </ol>
            </section>
          )}
          {expanded && !checkpoint?.recent?.length && goal.progress && (
            <p>最近新增恢复依据 · {toolName(goal.progress.tool)}</p>
          )}
          {goal.reason && (!showStall || expanded) &&
            (!expanded || !checkpoint?.issues?.some((issue) => goal.reason?.includes(issue.text))) && (
              <p>状态原因 · {goal.reason}</p>
            )}
          {goal.summary && (
            <p>
              {goal.status === 'completed' ? '完成结果' : '阶段说明'} · {goal.summary}
            </p>
          )}
          {goal.evidence && <p>目标验收依据 · {goal.evidence}</p>}
        </>
      )}
    </section>
  );
}
