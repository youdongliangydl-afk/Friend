import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type {
  PersonalComparison, PersonalCondition, PersonalContinuityRequest, PersonalContinuityView, PersonalRevisionView,
} from '../personal-continuity-contract';

const planLabels: Record<PersonalContinuityView['status'], string> = {
  proposed: '待你授权', scheduled: '已安排', completed: '已跟进', revoked: '已撤销',
  expired: '已过期', blocked: '未能跟进', dismissed: '未授权',
};
const operators = { gt:'超过', gte:'达到或超过', lt:'低于', lte:'低于或等于' } as const;

function rhythm(plan: PersonalContinuityView) {
  const n = plan.repeatMinutes;
  if (!n) return '一次';
  if (n % 1440 === 0) return n === 1440 ? '每天' : '每 ' + n / 1440 + ' 天';
  if (n % 60 === 0) return n === 60 ? '每小时' : '每 ' + n / 60 + ' 小时';
  return n === 1 ? '每分钟' : '每 ' + n + ' 分钟';
}

function planState(plan: PersonalContinuityView) {
  if (plan.status === 'scheduled' && plan.repeatMinutes)
    return plan.condition ? '等待条件满足' : '周期跟进中';
  if (plan.triggeredAt) return plan.read ? '已提醒' : '条件已满足';
  return planLabels[plan.status];
}

function ConditionEditor({value,locked,save,close}: {
  value:PersonalCondition; locked:boolean; save:(next:PersonalCondition)=>void; close:()=>void;
}) {
  const [operator,change] = useState(value.operator);
  const [text,set] = useState(String(value.threshold));
  const threshold = Number(text.trim());
  const invalid = !/^-?\d{1,15}(?:\.\d{1,6})?$/u.test(text.trim()) ||
    !Number.isSafeInteger(Math.round(threshold * 1e6)) ||
    (operator === value.operator && threshold === value.threshold);
  return <div className="pa-answer-options" role="group" aria-label="修改条件">
    <select aria-label="比较方式" value={operator} disabled={locked}
      onChange={event=>change(event.target.value as PersonalCondition['operator'])}>
      {Object.entries(operators).map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select>
    <input aria-label="提醒阈值" inputMode="decimal" value={text} maxLength={23} disabled={locked}
      onChange={event=>set(event.target.value)} style={{width:'9em',maxWidth:'100%'}}/>
    <button type="button" disabled={locked || invalid} onClick={()=>save({operator,threshold})}>重新预览</button>
    <button type="button" disabled={locked} onClick={close}>放弃修改</button>
  </div>;
}

const statusLabels: Record<PersonalComparison['status'], string> = {
  comparable: '同口径', new: '新增样本', missing: '缺少资料', incomparable: '口径不同', unchanged: '未见新资料',
};
const date = (at: number) => new Date(at).toLocaleString('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

export function RevisionScope({ revision, finished }: { revision: PersonalRevisionView; finished: boolean }) {
  const rows = [
    ['优先处理', revision.priority], [finished ? '本次调整' : '待更新', revision.affected],
    ['不受影响', revision.retained], ['本版移出', revision.excluded],
  ] as const;
  if (!rows.some(([, files]) => files.length)) return null;
  return <section aria-label="要求变更" className="pa-detail__section pa-scope">
    <h3>本次要求的影响</h3>
    {rows.map(([label, files]) => files.length > 0 && <div key={label}>
      <b>{label}</b><span>{files.join('、')}</span>
    </div>)}
    {!finished && !!revision.affected.length && <small>旧版保留在历史汇报中。</small>}
  </section>;
}

function ComparisonRows({ rows }: { rows: PersonalComparison[] }) {
  return <div className="pa-comparisons">{rows.map((row, index) => (
    <div key={index} data-result={row.status}>
      <strong>{row.label}</strong><small>{statusLabels[row.status]}</small>
      <p>{row.detail}</p>
    </div>
  ))}</div>;
}

// This component is mounted in the read-only rail. Its only action is navigation.
export function FollowupSummary({ plan, onShow }: {
  plan: PersonalContinuityView; onShow?: (plan: PersonalContinuityView) => void;
}) {
  return <div className="pa-followup-summary">
    <strong>{plan.title}</strong><span>{planState(plan)}</span>
    <p>{plan.project} · {plan.repeatMinutes && rhythm(plan) + ' · '}{date(plan.nextAt ?? plan.at)}</p>
    {plan.summary && <p>{plan.summary}</p>}
    {onShow && <button type="button" className="pa-to-chat" onClick={() => onShow(plan)}>
      {plan.status === 'proposed' ? '回主对话核对授权' :
        plan.status === 'scheduled' ? '回主对话管理授权' : '回主对话查看详情'}
      <Icon name="forward" size={13}/>
    </button>}
  </div>;
}

type Op = PersonalContinuityRequest['op'];
export function followupAction(ownerId: string, plan: PersonalContinuityView, op: Op): PersonalContinuityRequest | undefined {
  if (!ownerId || !plan.id || !plan.token || op === 'edit') return;
  if (op === 'ack' && plan.status === 'completed' && plan.triggeredAt && !plan.read)
    return { ownerId,op,id:plan.id,token:plan.token };
  const proposal = plan.status === 'proposed' && (op === 'confirm' || op === 'dismiss');
  if (!proposal && !(plan.status === 'scheduled' && op === 'revoke')) return;
  if (op === 'confirm' && (!plan.project || !plan.sources.length || !Number.isFinite(plan.at) ||
    !Number.isFinite(plan.expiresAt) || plan.expiresAt <= plan.at ||
    plan.sources.some(s => !s.label || !s.path || !s.basis))) return;
  return { ownerId, op, id: plan.id, token: plan.token };
}

export function PersonalFollowups({ ownerId, plans, selected, show, submit, inline }: {
  ownerId: string;
  inline?: boolean;
  plans: PersonalContinuityView[];
  selected?: string;
  show: (id?: string) => void;
  submit: (request: PersonalContinuityRequest) => Promise<void>;
}) {
  const plan = plans.find(p => p.id === selected);
  const reminders = plans.filter(p=>p.status === 'completed' && p.triggeredAt && !p.read);
  const proposals = [...reminders,...plans.filter(p => p.status === 'proposed')];
  const [list, setList] = useState(false);
  const [pending, setPending] = useState<PersonalContinuityRequest>();
  const [failure, setFailure] = useState<PersonalContinuityRequest>();
  const lock = useRef(false);
  // Details never survive a switch of owner, plan, operation token, or scope.
  const identity = plan && JSON.stringify([ownerId, plan.id, plan.token, plan.status, plan.at, plan.expiresAt,
    plan.project, plan.sources, plan.repeatMinutes, plan.condition]);
  const [editing, setEditing] = useState<string>();
  const [opened, setOpened] = useState<string>();
  useEffect(() => {setOpened(undefined); setEditing(undefined);}, [identity]);
  const detailed = !!identity && identity === opened;
  if (!plan && !proposals.length) return null;

  async function act(target: PersonalContinuityView, op: Op, condition?: PersonalCondition) {
    const request = op === 'edit' && condition && target.status === 'proposed' && target.condition
      ? {ownerId,op,id:target.id,token:target.token,condition} : followupAction(ownerId, target, op);
    if (!request || lock.current) return;
    lock.current = true;
    setFailure(undefined);
    setPending(request);
    try {
      await submit(request);
    } catch {
      setFailure(request);
    } finally {
      lock.current = false;
      setPending(undefined);
    }
  }
  if (!plan) return <div className="pa-status pa-followups">
    <div className="pa-status-row">
      <button type="button" className="pa-status-toggle"
        onClick={() => proposals.length === 1 ? show(proposals[0].id) : setList(!list)}>
        <span className="pa-status-dot" aria-hidden="true"/>
        <span className="pa-status-summary">{reminders.length ?
          '条件已满足 · ' + (proposals.length === 1 ? reminders[0].summary : reminders.length + ' 条提醒，待授权 ' + (proposals.length-reminders.length) + ' 项') :
          '待授权跟进 · ' + (proposals.length === 1 ? proposals[0].title : proposals.length)}</span>
        <Icon name="forward" size={13}/>
      </button>
    </div>
    {list && proposals.length > 1 && <div className="pa-status-content pa-pending-list">
      {proposals.map(p => <button key={p.id} type="button" onClick={() => { setList(false); show(p.id); }}>
        <span>{p.triggeredAt ? '提醒 · ' : '待授权 · '}{p.title} · {p.project} · {date(p.triggeredAt ?? p.at)}</span>
      </button>)}
    </div>}
  </div>;
  if (plan.status === 'dismissed' && !detailed) return (
    <section className="pa-reply pa-followups pa-declined" aria-label="未授权跟进">
      <Icon name="history" size={16}/><strong>{plan.title}</strong><span role="status">未授权</span>
      <button type="button" aria-expanded="false" onClick={() => setOpened(identity)}>
        查看范围<Icon name="forward" size={14}/>
      </button>
    </section>
  );
  const proposed = plan.status === 'proposed';
  const category = plan.condition ? '条件' : plan.repeatMinutes ? '周期' : '一次';
  const approve = plan.repeatMinutes ? '确认' + category + '跟进' : '授权跟进一次';
  const actions: [Op, string][] = proposed ? detailed ?
    [['dismiss', '暂不授权'], ['confirm', approve]] : [['dismiss', '暂不授权']]
    : plan.status === 'scheduled' ? [['revoke', '撤销跟进']] :
      plan.triggeredAt && !plan.read ? [['ack','标为已读']] : [];
  const once = !plan.repeatMinutes;
  return <section className="pa-reply pa-followups" data-once={once || undefined} aria-label="跟进范围" key={plan.id}>
    <div className="pa-reply__heading">
      <strong>{proposed && !once && <Icon name="eye" size={16}/>} {plan.title}</strong>
      <span className="pa-plan-state">{!proposed ? planState(plan) : !detailed ? '仅预览 · 未授权'
        : once ? '待你授权' : '核对' + category + '授权 · 未授权'}</span>
      {(!inline || plan.status === 'dismissed') && <button type="button"
        onClick={() => plan.status === 'dismissed' ? setOpened(undefined) : show()}>收起</button>}
    </div>
    <p className="pa-plan-project">{once ? '来源' : '资料位置'}　{plan.project}</p>
    <p className="pa-plan-time">
      <span>{once ? '核对一次' : '首次核对'}　{date(plan.at)}
        {plan.repeatMinutes && <> · {rhythm(plan)}核对一次</>}
      </span>
      {!once && <br/>}<span>{once ? '截止' : '截止时间'}　{date(plan.expiresAt)}</span>
      {plan.nextAt && plan.nextAt !== plan.at && <><br/>下次核对　{date(plan.nextAt)}</>}
    </p>
    {plan.condition && <p><strong>{plan.sources[0].label} {operators[plan.condition.operator]} {plan.condition.threshold}</strong>
      {' · 满足时提醒一次并结束'}</p>}
    <ul>{plan.sources.map((s, i) => <li key={i}>
      <b>{s.label}</b>　{s.basis}
      <span>{s.previousPath ? '基准 ' + s.previousPath + ' → 本期 ' : once ? '' : '本期 '}{s.path}</span>
    </li>)}</ul>
    {plan.summary && (plan.condition || !plan.comparisons.some(row => row.detail === plan.summary)) && <p>{plan.summary}</p>}
    {plan.triggeredAt && <p>达到条件　{date(plan.triggeredAt)}</p>}
    {!plan.condition && (plan.status === 'completed' || plan.checkedAt) && <ComparisonRows rows={plan.comparisons}/>}
    {proposed && plan.repeatMinutes && <p>{plan.sources.some(source=>source.previousPath) && '批准时先读取基准，之后与上一次核对的结果比较。'}
      只按上述周期读取列出的资料，离线错过多次只核对一次。到期自动结束，可提前撤销。不改原件，不外发。
      {!detailed && '查看详情后才能确认。'}</p>}
    {proposed && once && <p className="watch-permissions">
      {plan.sources.some(source => source.previousPath) && '授权时读取基准 · '}
      只读所列文件 · 不外发 · 执行前可撤销
    </p>}
    {plan.status === 'scheduled' && plan.repeatMinutes && <p>只按上述周期核对，不改原件，不外发。</p>}
    {failure?.id === plan.id && failure.token === plan.token &&
      <p role="alert">暂时无法确认操作结果，请核对资料授权和最新跟进状态。</p>}
    {proposed && plan.condition && editing === identity ?
      <ConditionEditor key={identity} value={plan.condition} locked={!!pending}
        close={()=>setEditing(undefined)} save={value=>void act(plan,'edit',value)}/> :
    !!actions.length && <div className="pa-answer-options" data-preview-only={proposed && !detailed || undefined}>
      {actions.map(([op, text]) => <button type="button" key={op} data-operation={op}
        disabled={!!pending || !followupAction(ownerId, plan, op)}
        onClick={event => { if (event.detail < 2) void act(plan, op); }}>
        {pending?.id === plan.id && pending.op === op ? '正在核对…' : text}
      </button>)}
      {proposed && plan.condition && <button type="button" disabled={!!pending}
        onClick={()=>setEditing(identity)}>修改条件</button>}
      {proposed && <button type="button" className="pa-plan-details" disabled={!!pending}
        aria-expanded={detailed} onClick={() => setOpened(detailed ? undefined : identity)}>
        {detailed ? '返回预览' : '查看' + category + '授权详情'}
      </button>}
    </div>}
  </section>;
}
