import { useEffect, useRef, useState } from 'react';
import type { CompanionProps, Goal } from '../companion-contract';
import { nextGoalDate } from '../goal-calendar';
import { errorText } from './personal-bridge';
import { GoalProposalCard } from './GoalProposalCard';
import { GoalDetails, goalLabels, goalTones } from './GoalDetails';
import { goalRhythm, goalWhen, type GoalDraft, type GoalEdit, type GoalRequest } from './goal-proposal';

type GoalProps = CompanionProps & {onDismiss:()=>void; onGoalHandled?:()=>void; goalRequest?:GoalRequest};

function useGoalAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function submit(request:()=>Promise<Goal>, finish:(item:Goal)=>void) {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setError('');
    try {
      const item = await request();
      if (mounted.current) finish(item);
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      active.current = false;
      if (mounted.current) setPending(false);
    }
  }
  return {error, setError, pending, submit};
}

export function GoalCreation({view, run, onChat, onDismiss, goalRequest}:GoalProps) {
  const action = useGoalAction();
  const [existing, setExisting] = useState<string>();
  const duplicate = view.goals.find(item => item.id === existing);
  function confirm(draft:GoalDraft) {
    const linked = view.goals.find(item => item.title === draft.title && (item.state === 'active' || item.state === 'paused'));
    if (linked) {
      setExisting(linked.id);
      return;
    }
    const known = new Set(view.goals.map(item => item.id));
    void action.submit(async () => {
      const next = await run(draft);
      const matches = next.goals.filter(item => !known.has(item.id) && item.title === draft.title &&
        item.deadline === draft.deadline && item.cadenceDays === draft.cadenceDays && item.followup === draft.followup &&
        item.repetitions?.target === draft.targetCount && (draft.due === undefined || item.due === draft.due));
      if (next.owner !== view.owner || matches.length !== 1) throw Error('创建结果待核对，请查看「我的事项」');
      return matches[0];
    }, onChat);
  }
  return <section className="companion-chat-card goal-chat" aria-label="建立长期目标" aria-busy={action.pending}>
    <GoalProposalCard initial={goalRequest} pending={action.pending} confirm={confirm} dismiss={onDismiss} />
    {action.error && <p role="alert" className="companion-error">{action.error}</p>}
    {duplicate && <div className="companion-actions">
      <p>已有同名目标「{duplicate.title}」。</p>
      <button className="companion-button" type="button" onClick={() => onChat(duplicate)}>查看已有目标</button>
    </div>}
  </section>;
}

function GoalProgress({ goal, send, dismiss, pending }: {
  goal: Goal; send: (edit: GoalEdit) => void; dismiss: () => void; pending: boolean;
}) {
  const [progress, setProgress] = useState('');
  const [stageId, setStageId] = useState('');
  const [count, setCount] = useState(false);
  const reps = goal.repetitions;
  const last = reps && reps.completed + 1 === reps.target;
  const selectedStage = goal.stages.find(stage => stage.id === stageId);
  return <form className="companion-goal-form" onSubmit={event => {
    event.preventDefault();
    if (progress.trim()) send({ action: count ? 'increment' : 'progress', progress: progress.trim(), stageId: stageId || undefined });
  }}>
    <label>进展<textarea rows={2} required maxLength={4000} value={progress} disabled={pending}
      onChange={event => setProgress(event.target.value)} /></label>
    {!!goal.stages.length && <label>阶段<select value={stageId} disabled={pending} onChange={event => setStageId(event.target.value)}>
      <option value="">整个目标</option>{goal.stages.map(stage => <option key={stage.id} value={stage.id}>{stage.title}</option>)}
    </select></label>}
    {reps && reps.completed < reps.target && <label className="goal-count-report">
      <input type="checkbox" checked={count} disabled={pending} onChange={event => setCount(event.target.checked)} />
      记录 1 次{last && ' · 达成后停止跟进'}
    </label>}
    <div className="companion-actions">
      <button type="submit" className="companion-button is-primary" disabled={pending || !progress.trim()}>
        {count && last ? '确认达成并保存' : '保存进展'}
      </button>
      {!count && selectedStage && !selectedStage.done && <button type="button" className="companion-button" disabled={pending}
        onClick={() => send({ action: 'complete', stageId: selectedStage.id, progress: progress.trim() || undefined })}>确认已完成此阶段</button>}
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={dismiss}>关闭</button>
    </div>
  </form>;
}

type Decision = 'pause' | 'resume' | 'cancel' | 'complete' | 'stopRound' | 'skipNext' | 'increment';
type Panel = Decision | 'progress' | 'change' | 'manage';

function decision(goal:Goal, action:Decision):[string,string] {
  switch (action) {
    case 'pause': return ['需手动恢复', '暂停目标'];
    case 'resume': return [goalRhythm(goal), '恢复跟进'];
    case 'cancel': return [`结束后不可恢复。保留 ${goal.progressLog?.length ?? 0} 条进展与 ${goal.results.length} 份资料。`, '结束目标'];
    case 'complete': return ['标记后停止跟进', '目标已实现'];
    case 'stopRound': return [goal.followup === 'once' ? '保留成果，暂停目标' : '后续沿用原安排', '停止本轮'];
    case 'skipNext': return [`${goalWhen(goal.due)} → ${goalWhen(nextGoalDate(goal))}`, '跳过本次'];
    case 'increment': return ['最后 1 次 · 达成后停止跟进', '记录完成'];
  }
}

function ManageGoal({goal, open}: {goal:Goal; open:(type?:Panel)=>void}) {
  const last = goal.deadline !== undefined && nextGoalDate(goal) >= goal.deadline;
  const periodic = !goal.followup || goal.followup === 'periodic';
  const reached = goal.due <= Date.now();
  return <div className="goal-management">
    {goal.state === 'paused' ?
      <div><button type="button" className="companion-button" onClick={() => open('resume')}>恢复跟进</button></div>
      : <>
        {goal.activeRound ? <div>
          <button type="button" className="companion-button" onClick={() => open('stopRound')}>停止本轮</button>
        </div> : periodic && <div>
          <small>{last ? '截止前最后一次' : reached ? '本次已到期' : goalWhen(goal.due)}</small>
          <button type="button" className="companion-button" disabled={last || reached} onClick={() => open('skipNext')}>跳过这一次</button>
        </div>}
        <div><button type="button" className="companion-button" onClick={() => open('pause')}>暂停整个目标</button></div>
      </>}
    <div><button type="button" className="companion-button" onClick={() => open('complete')}>标记目标已实现</button></div>
    <div><button type="button" className="companion-button is-danger" onClick={() => open('cancel')}>结束目标</button></div>
    <button type="button" className="companion-button is-plain" onClick={() => open()}>返回目标</button>
  </div>;
}

export function GoalControls({goal, view, run, onDismiss, goalRequest, onGoalHandled}:GoalProps & {goal:Goal}) {
  const [panel, setPanel] = useState<{type:Panel; version:number; roundId?:string; request?:GoalRequest} | undefined>(
    goalRequest?.target?.id === goal.id ? {type:'change', version:goalRequest.target.version, request:goalRequest} : undefined);
  const action = useGoalAction();
  const outdated = panel && (panel.version !== goal.version ||
    (['stopRound','skipNext','manage'].includes(panel.type) && panel.roundId !== goal.activeRound));
  const editable = goal.state === 'active' || goal.state === 'paused';
  const reps = goal.repetitions;
  function open(type?:Panel) {
    action.setError('');
    if (!type && panel?.request) onGoalHandled?.();
    setPanel(type ? {type, version:goal.version, roundId:goal.activeRound} : undefined);
  }
  function send(edit:GoalEdit) {
    if (outdated || (!panel && edit.action !== 'increment')) return;
    const version = panel?.version ?? goal.version;
    void action.submit(async () => {
      const next = await run({op:'goalUpdate', id:goal.id, version, ...edit});
      const saved = next.goals.find(item => item.id === goal.id);
      if (next.owner !== view.owner || !saved || saved.version <= version) throw Error('更改结果待核对');
      return saved;
    }, () => open());
  }
  function confirm(type:Decision) {
    const [text,label] = decision(goal,type);
    return <div className="companion-goal-form">
      {type === 'cancel' && <h3>结束这个目标？</h3>}
      <p>{text}</p>
      <div className="companion-actions">
        <button type="button" className="companion-button is-plain" disabled={action.pending} onClick={() => open()}>取消</button>
        <button type="button" className={'companion-button ' + (type === 'cancel' ? 'is-danger' : 'is-primary')}
          disabled={action.pending} onClick={() => send({action:type, ...(type === 'stopRound' && {roundId:panel?.roundId}),
            ...(type === 'skipNext' && {due:goal.due})})}>{label}</button>
      </div>
    </div>;
  }
  return <section className="companion-chat-card goal-chat" aria-label="当前目标" aria-busy={action.pending}>
    <div className="companion-chat-heading">
      <h3>{goal.title}</h3><span className="companion-badge" data-tone={goalTones[goal.state]}>{goalLabels[goal.state]}</span>
      <button type="button" className="companion-button is-link" disabled={action.pending} aria-label="移除引用" title="移除引用" onClick={onDismiss}>×</button>
    </div>
    {action.error && <p role="alert" className="companion-error">{action.error}</p>}
    {panel ? outdated ? <div className="companion-actions">
      <p role="status">目标已更新</p>
      <button type="button" className="companion-button" disabled={action.pending} onClick={() => open()}>返回目标</button>
    </div> : panel.type === 'manage' ? <ManageGoal goal={goal} open={open} />
      : panel.type === 'progress' ? <GoalProgress goal={goal} send={send} dismiss={() => open()} pending={action.pending} />
      : panel.type === 'change' ? <GoalProposalCard initial={panel.request} goal={goal} confirm={send} dismiss={() => open()} pending={action.pending} />
      : confirm(panel.type)
    : <>
      <GoalDetails goal={goal}>{editable && <div className="companion-actions">
        {reps && reps.completed < reps.target && <button type="button" className="companion-button is-link"
          disabled={action.pending} onClick={() => reps.completed + 1 === reps.target ? open('increment') : send({action:'increment'})}>我又完成了一次</button>}
        <button type="button" className="companion-button is-link" disabled={action.pending} onClick={() => open('progress')}>更新进展</button>
      </div>}</GoalDetails>
      {editable && <div className="companion-actions companion-goal-actions">
        <button type="button" className="companion-button is-link" disabled={action.pending} onClick={() => open('manage')}>管理跟进</button>
        <button type="button" className="companion-button" disabled={action.pending} onClick={() => open('change')}>调整节奏</button>
        {goal.state === 'paused' && <button type="button" className="companion-button is-primary" disabled={action.pending} onClick={() => open('resume')}>恢复跟进</button>}
      </div>}
    </>}
  </section>;
}
