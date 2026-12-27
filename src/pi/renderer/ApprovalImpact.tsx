import type { Pending } from '../shared';
import { approvalImpact, externalSummary } from '../approval-safety';

export function approvalLabels(pending: Pending) {
  switch (approvalImpact(pending)) {
    case 'external': return { cancel: '取消', confirm: '确认本次操作' };
    case 'replace': return { cancel: '取消', confirm: '确认覆盖' };
    case 'delete': return { cancel: '取消', confirm: '确认删除' };
  }
}

export function ApprovalImpact({ pending }: { pending: Pending }) {
  const impact = approvalImpact(pending);
  if (!impact) return null;
  return (
    <section className="pi-approval-impact" aria-label="本次操作的影响">
      {impact === 'external' ? <>
        <strong>仅允许下方服务按本次内容操作一次</strong>
        {externalSummary(pending.detail).map(({key, label, text}) =>
          <p key={key}>{label}　<bdi style={{whiteSpace: 'pre-wrap'}}>{text || '（空）'}</bdi></p>)}
        <p>提交后可能无法撤回。请核对服务、对象和全部内容。更改后需要重新确认。外发后，送达情况以收件回执为准。</p>
      </> : <>
        <strong>{impact === 'replace' ? '将覆盖现有文件' : '将删除以下内容，可能无法恢复'}</strong>
        <bdi className="pi-pending-target">{pending.target}</bdi>
        <p>{impact === 'replace' ? '请核对原文和新内容。' : ''}取消会保留原件。本次确认只对当前版本生效。</p>
      </>}
    </section>
  );
}
