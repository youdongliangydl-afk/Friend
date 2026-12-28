import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type {
  PersonalComparison, PersonalContinuityRequest, PersonalContinuityView, PersonalRevisionView,
} from '../personal-continuity-contract';

const planLabels: Record<PersonalContinuityView['status'], string> = {
  proposed: '待你授权', scheduled: '已授权一次', completed: '已跟进', revoked: '已撤销',
  expired: '已过期', blocked: '未能跟进', dismissed: '未授权',
};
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
    <strong>{plan.title}</strong><span>{planLabels[plan.status]}</span>
    <p>{plan.project} · {date(plan.at)}</p>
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
  if (!ownerId || !plan.id || !plan.token) return;
  const proposal = plan.status === 'proposed' && (op === 'confirm' || op === 'dismiss');
  if (!proposal && !(plan.status === 'scheduled' && op === 'revoke')) return;
  if (op === 'confirm' && (!plan.project || !plan.sources.length || !Number.isFinite(plan.at) ||
    !Number.isFinite(plan.expiresAt) || plan.expiresAt < plan.at ||
    plan.sources.some(s => !s.label || !s.path || !s.basis))) return;
  return { ownerId, op, id: plan.id, token: plan.token };
}

export function PersonalFollowups({ ownerId, plans, selected, show, submit }: {
  ownerId: string;
  plans: PersonalContinuityView[];
  selected?: string;
  show: (id?: string) => void;
  submit: (request: PersonalContinuityRequest) => Promise<void>;
}) {
  const plan = plans.find(p => p.id === selected);
  const proposals = plans.filter(p => p.status === 'proposed');
  const [list, setList] = useState(false);
  const [pending, setPending] = useState<PersonalContinuityRequest>();
  const [failure, setFailure] = useState<PersonalContinuityRequest>();
  const lock = useRef(false);
  // Details never survive a switch of owner, plan, operation token, or scope.
  const identity = plan && JSON.stringify([ownerId, plan.id, plan.token, plan.status, plan.at, plan.expiresAt,
    plan.project, plan.sources]);
  const [opened, setOpened] = useState<string>();
  useEffect(() => setOpened(undefined), [identity]);
  const detailed = !!identity && identity === opened;
  if (!plan && !proposals.length) return null;

  async function act(target: PersonalContinuityView, op: Op) {
    const request = followupAction(ownerId, target, op);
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
        <span className="pa-status-summary">待授权跟进 · {proposals.length === 1 ? proposals[0].title : proposals.length}</span>
        <Icon name="forward" size={13}/>
      </button>
    </div>
    {list && proposals.length > 1 && <div className="pa-status-content pa-pending-list">
      {proposals.map(p => <button key={p.id} type="button" onClick={() => { setList(false); show(p.id); }}>
        <span>{p.title} · {p.project} · {date(p.at)}</span>
      </button>)}
    </div>}
  </div>;
  if (plan.status === 'dismissed' && !detailed) return (
    <section className="pa-reply pa-followups pa-declined" aria-label="未授权跟进">
      <Icon name="history" size={16}/><strong>{plan.title}</strong><span role="status">未授权，不会执行</span>
      <button type="button" aria-expanded="false" onClick={() => setOpened(identity)}>
        查看范围<Icon name="forward" size={14}/>
      </button>
    </section>
  );
  const proposed = plan.status === 'proposed';
  const actions: [Op, string][] = proposed ? detailed ?
    [['dismiss', '暂不授权'], ['confirm', '授权跟进一次']] : [['dismiss', '暂不授权']]
    : plan.status === 'scheduled' ? [['revoke', '撤销跟进']] : [];
  return <section className="pa-reply pa-followups" aria-label="跟进范围" key={plan.id}>
    <div className="pa-reply__heading">
      <strong>{proposed && <Icon name="eye" size={16}/>} {plan.title}</strong>
      <span className="pa-plan-state">{proposed ? detailed ? '核对一次授权 · 未授权' : '仅预览 · 未授权' : planLabels[plan.status]}</span>
      <button type="button" onClick={() => plan.status === 'dismissed' ? setOpened(undefined) : show()}>收起</button>
    </div>
    <p className="pa-plan-project">项目　{plan.project}</p>
    <p>跟进时间　{date(plan.at)}<br/>最晚执行　{date(plan.expiresAt)}</p>
    <ul>{plan.sources.map((s, i) => <li key={i}>
      <b>{s.label}</b>　{s.basis}
      <span>{s.previousPath ? '基准 ' + s.previousPath + ' → ' : ''}本期 {s.path}</span>
    </li>)}</ul>
    {plan.summary && !plan.comparisons.some(row => row.detail === plan.summary) && <p>{plan.summary}</p>}
    {plan.status === 'completed' && <ComparisonRows rows={plan.comparisons}/>}
    {proposed && <p>授权时核对基准，到时只在这个项目读取列出的文件一次。不改原件，不外发。
      {detailed ? '在到时执行前，可从工作台打开事项，回主对话选择「撤销跟进」。' : '可撤销。查看详情后才能选择「授权跟进一次」。'}
    </p>}
    {plan.status === 'scheduled' && <p>仅按上述范围读取一次，不改原件，不外发。撤销后不再执行。</p>}
    {failure?.id === plan.id && failure.token === plan.token &&
      <p role="alert">暂时无法确认操作结果，请核对项目授权和最新跟进状态。</p>}
    {!!actions.length && <div className="pa-answer-options" data-preview-only={proposed && !detailed || undefined}>
      {actions.map(([op, text]) => <button type="button" key={op} data-operation={op}
        disabled={!!pending || !followupAction(ownerId, plan, op)}
        onClick={event => { if (event.detail < 2) void act(plan, op); }}>
        {pending?.id === plan.id && pending.op === op ? '正在核对…' : text}
      </button>)}
      {proposed && <button type="button" className="pa-plan-details" disabled={!!pending}
        aria-expanded={detailed} onClick={() => setOpened(detailed ? undefined : identity)}>
        {detailed ? '返回预览' : '查看一次授权详情'}
      </button>}
    </div>}
  </section>;
}
