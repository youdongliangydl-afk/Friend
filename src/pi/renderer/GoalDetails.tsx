import type { ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { Goal } from '../companion-contract';
import { goalRhythm, goalWhen } from './goal-proposal';

export const goalLabels = {active:'长期目标', paused:'已暂停', cancelled:'已结束', completed:'已完成'} as const;
export const goalTones = {active:'green', paused:'amber', cancelled:'muted', completed:'green'} as const;

export function goalSummary(goal:Goal) {
  const reps = goal.repetitions;
  const summary = reps ? `${reps.completed} / ${reps.target} 次` : goal.progress || goal.stages.find(stage => !stage.done)?.title;
  const next = goal.state === 'paused' ? '已暂停，需手动恢复'
    : goal.state !== 'active' ? '已停止跟进，保留已有记录'
    : goal.activeRound ? '正在跟进'
    : goal.followup === 'progress' ? '手动更新进展'
    : '下次跟进 ' + goalWhen(goal.due);
  return [summary, next].filter(Boolean).join(' · ');
}

export function GoalDetails({ goal, children }: {goal:Goal; children?:ReactNode}) {
  const open = goal.state === 'active' || goal.state === 'paused';
  const stage = open ? goal.stages.find(s => !s.done) : undefined;
  const reps = goal.repetitions;
  return <div className="companion-goal-detail">
    <div className="companion-goal-meta">
      <span><Icon name="schedule" size={15} />{goal.deadline ? '截止于 ' + goalWhen(goal.deadline) : '未指定截止时间'}</span>
      {open && <span>{goalRhythm(goal)}</span>}
      {goal.state === 'active' && goal.followup !== 'progress' &&
        <span>{goal.activeRound ? '正在跟进' : '下次跟进 ' + goalWhen(goal.due)}</span>}
    </div>
    <section className="companion-goal-panel goal-personal">
      <h4>本人进展{reps && <span>{reps.completed} / {reps.target} 次</span>}</h4>
      {reps && <div className="goal-meter" role="progressbar" aria-label="本人完成次数"
        aria-valuemin={0} aria-valuenow={reps.completed} aria-valuemax={reps.target}>
        {Array.from({length:reps.target}, (_,index) => <span key={index} data-done={index < reps.completed || undefined} />)}
      </div>}
      <p className="companion-protected-text">{goal.progress || '还没有记录本人进展。'}</p>
      {!!goal.progressLog?.length && <details>
        <summary>进展记录</summary>
        <ul className="companion-goal-log">
          {goal.progressLog.slice().reverse().map(entry => <li key={entry.id}>
            <small>{[goalWhen(entry.at), entry.stageTitle].filter(Boolean).join(' · ')}</small>
            <p className="companion-protected-text">{entry.text}</p>
          </li>)}
        </ul>
      </details>}
      {children}
    </section>
    <section>
      <h4>助理成果与资料</h4>
      {goal.results.length ? goal.results.slice().reverse().map(result => <details className="companion-document-row" key={result.id}>
        <summary><span className="companion-art"><Icon name="file" size={20} /></span><span><strong>{result.title}</strong>
          <small>{[goalWhen(result.at), result.evidence?.stageTitle].filter(Boolean).join(' · ')}</small></span><span className="goal-read">查看</span></summary>
        <div className="companion-doc">{result.body.trim() ? <Markdown text={result.body} /> : <p role="status">这份成果的正文暂不可用。</p>}</div>
      </details>) : <p className="companion-muted">还没有助理成果。</p>}
    </section>
    {goal.lastNote && <p className="companion-muted" role="status">{goal.lastNote}</p>}
    <details className="companion-goal-panel">
      <summary>阶段计划与跟进记录</summary>
      {goal.created && <small className="companion-muted">{goalWhen(goal.created)} 建立</small>}
      {goal.next && open && <><h4>下一步</h4><p className="companion-protected-text">{goal.next}</p></>}
      {goal.stages.length ? <ol className="companion-stages">
        {goal.stages.map((step, index) => <li key={step.id} data-current={step === stage || undefined}>
          <span className="companion-stages__dot" aria-hidden="true">{step.done ? <Icon name="check" size={15} /> : index + 1}</span>
          <div><strong>{step.title}</strong>
            <small>{step.done ? '阶段已完成' : step === stage ? '当前阶段' : '未完成'}</small>
            {step.tasks.length > 0 && <ul>{step.tasks.map((task, i) => <li key={i}>{task}</li>)}</ul>}
          </div>
        </li>)}
      </ol> : <p className="companion-muted">还没有阶段计划。</p>}
      {!!goal.planChanges?.length && <>
        <h4>计划调整</h4>
        <ul className="companion-goal-log">
          {goal.planChanges.map(change => <li key={change.id}>
            <small>{goalWhen(change.at)}</small><strong>{change.summary}</strong><p>{change.reason}</p>
          </li>)}
        </ul>
      </>}
      {!!goal.scheduleLog?.length && <>
        <h4>执行记录</h4>
        <ul className="companion-goal-log">
          {goal.scheduleLog.map(entry => <li key={entry.id}>
            <small>{goalWhen(entry.at)}</small><strong>{entry.kind === 'coalesced' ? '合并周期' : '跳过执行'} · {entry.count} 次</strong>
            <p>{goalWhen(entry.from)}{entry.count > 1 && ' 至 ' + goalWhen(entry.through)} · {entry.reason}</p>
          </li>)}
        </ul>
      </>}
    </details>
  </div>;
}
