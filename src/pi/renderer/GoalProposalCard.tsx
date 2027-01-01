import { useState } from 'react';
import type { Goal } from '../companion-contract';
import {
  goalWhen, goalChange, goalDraft, goalRhythm, initialGoalFields, proposeGoal, validateGoal,
  type GoalDraft, type GoalEdit, type GoalFields, type GoalIssues, type GoalRequest,
} from './goal-proposal';

type Props = {
  pending:boolean; dismiss:()=>void; initial?:GoalRequest;
} & ({goal?:undefined; confirm:(draft:GoalDraft)=>void} | {goal:Goal; confirm:(edit:GoalEdit)=>void});

type Step = 'prompt' | 'edit' | 'review';

export function GoalProposalCard(props:Props) {
  const {goal, pending, dismiss} = props;
  const [proposal] = useState(() => props.initial && (props.initial.preview ??
    proposeGoal(props.initial.text, props.initial.at, goal)));
  const [request, setRequest] = useState(props.initial?.text ?? '');
  const [step, setStep] = useState<Step>(!proposal ? 'prompt' : Object.keys(proposal.issues).length ? 'edit' : 'review');
  const [fields, setFields] = useState<GoalFields>(() => proposal?.fields ?? initialGoalFields(goal));
  const [issues, setIssues] = useState<GoalIssues>(proposal?.issues ?? {});
  const [editing, setEditing] = useState<keyof GoalFields | 'all'>('all');
  const [confirmationId, setId] = useState(props.initial?.id ?? '');
  const [error, setError] = useState('');
  const field = (name:keyof GoalFields) => ({
    value: fields[name],
    onChange: (event:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement>) => {
      setFields({...fields, [name]:event.target.value});
      setError('');
    },
  });

  function rephrase() {
    if(props.initial?.preview)setRequest('');
    setStep('prompt');
  }
  function edit(name:keyof GoalFields | 'all') {
    setIssues({});
    setError('');
    setEditing(name);
    setStep('edit');
  }
  function review(next:GoalFields, warnings:GoalIssues) {
    setError('');
    setFields(next);
    setIssues(warnings);
    if (Object.keys(warnings).length) {
      setEditing('all');
      setStep('edit');
    } else {
      setId(crypto.randomUUID());
      setStep('review');
    }
  }
  function confirm() {
    const problems = validateGoal(fields, Date.now(), goal);
    if (Object.keys(problems).length) return review(fields, problems);
    if (!props.goal) return props.confirm(goalDraft(fields, confirmationId));
    const change = goalChange(fields, props.goal);
    if (Object.keys(change).length === 1) return setError('安排没有变化。');
    props.confirm(change);
  }
  const hasIssues = Object.keys(issues).length > 0;
  const visible = (key:keyof GoalFields) => hasIssues ? !!issues[key] : editing === 'all' || editing === key;
  const schedule = visible('mode') || visible('due') || visible('cadence');
  const cadence = fields.mode === 'periodic' ? Number(fields.cadence) : 7;
  const due = fields.due ? Date.parse(fields.due) : 0;
  const description = goalRhythm({followup:fields.mode, cadenceDays:cadence, due});
  const goBack = <button type="button" className="companion-button is-plain" disabled={pending}
    onClick={dismiss}>{goal ? '保留原安排' : '关闭'}</button>;
  const example = goal ? '例如，每周四下午三点跟进' : '例如，完成三次试讲，每周五上午十点跟进';
  return <div className="companion-goal-proposal">
    {step === 'prompt' ? <form className="companion-goal-form" onSubmit={event => {
      event.preventDefault();
      if (!request.trim()) return;
      const proposal = proposeGoal(request, Date.now(), goal);
      review(proposal.fields, proposal.issues);
    }}>
      <h3>{goal ? '想改到什么时候跟进？' : '想让我长期跟进什么？'}</h3>
      <p className="companion-muted">{goal ? '当前安排 · ' + goalRhythm(goal) : '告诉我目标和时间，等你确认后再开始跟进。'}</p>
      <textarea autoFocus aria-label={goal ? '新的跟进时间' : '长期目标和时间'} maxLength={1500} rows={2}
        value={request} onChange={event => setRequest(event.target.value)} placeholder={example}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      <div className="companion-actions">
        <button type="button" className="companion-button is-link" onClick={() => edit('all')}>手动填写</button>
        <span className="goal-spacer" />{goBack}
        <button type="submit" className="companion-button is-primary" disabled={!request.trim()}>{goal ? '查看新安排' : '查看方案'}</button>
      </div>
    </form> : <>
      {request.trim() && <p className="goal-request">{request}</p>}
      {step === 'edit' ? <form className="companion-goal-form" onSubmit={event => {
        event.preventDefault();
        review(fields, validateGoal(fields, Date.now(), goal));
      }}>
        <h3>{hasIssues ? '还需要你核对' : '修改目标或节奏'}</h3>
        {hasIssues && <p className="companion-error" role="alert">{Object.values(issues).join(' ')}</p>}
        {visible('title') && <label>目标<input required maxLength={160} {...field('title')} /></label>}
        {visible('count') && <label>目标次数{!goal?.repetitions && '（可选）'}
          <input type="number" min={Math.max(goal?.repetitions?.completed ?? 0,1)} max={99} required={!!goal?.repetitions} {...field('count')} /></label>}
        {visible('deadline') && <label>截止时间（可选）<input type="datetime-local" {...field('deadline')} /></label>}
        {schedule && <div className="goal-time-fields">
          {(visible('mode') || !hasIssues) && <label>跟进方式<select {...field('mode')}>
            <option value="periodic">定期回顾</option>
            <option value="once">只跟进一次</option>
            <option value="progress">更新进展后跟进</option>
          </select></label>}
          {fields.mode !== 'progress' && <label>下次跟进<input type="datetime-local" required {...field('due')} /></label>}
          {fields.mode === 'periodic' && (visible('cadence') || visible('mode')) && <label>回顾间隔（天）
            <input type="number" min={1} max={3650} required {...field('cadence')} /></label>}
        </div>}
        {!goal && visible('stages') && <label>阶段（可选，每行一个）<textarea rows={2} maxLength={1452} {...field('stages')} /></label>}
        <div className="companion-actions">
          {hasIssues && <button type="button" className="companion-button is-link" onClick={() => edit('all')}>修改其他信息</button>}
          <button type="button" className="companion-button is-plain" onClick={rephrase}>换个说法</button>
          <span className="goal-spacer" />{goBack}
          <button type="submit" className="companion-button is-primary">核对安排</button>
        </div>
      </form> : <>
        <div className="companion-chat-heading"><h3>{goal ? '这样调整合适吗？' : '这样跟进合适吗？'}</h3>
          <span className="goal-spacer" /><span className="companion-badge">待确认</span>
        </div>
        <div className="companion-confirm-summary">
          <strong>{fields.title}</strong>
          <p>{fields.count && '共 ' + fields.count + ' 次 · '}{fields.deadline ? goalWhen(Date.parse(fields.deadline)) + ' 前完成' : '未指定截止时间'}</p>
          <p>{fields.mode !== 'progress' && '从 ' + goalWhen(due) + ' 起，'}{description}</p>
          {goal && <p className="companion-muted">原安排 · {goalRhythm(goal)}{goal.state === 'paused' && '，调整后仍需手动恢复'}</p>}
          {!goal && fields.stages.trim() && <p className="companion-protected-text">阶段计划　{fields.stages}</p>}
        </div>
        <div className="companion-actions">
          <button type="button" disabled={pending} className="companion-button is-link" onClick={() => edit('all')}>修改目标或节奏</button>
          <button type="button" disabled={pending} className="companion-button is-plain" onClick={rephrase}>继续改</button>
          <span className="goal-spacer" />{goBack}
          <button type="button" className="companion-button is-primary" disabled={pending} onClick={confirm}>
            {goal ? '确认调整' : '确认建立'}
          </button>
        </div>
        {error && <p className="companion-error" role="alert">{error}</p>}
      </>}
    </>}
  </div>;
}
