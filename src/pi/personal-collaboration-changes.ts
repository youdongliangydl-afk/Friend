import { createHash } from 'node:crypto';
import type { PersonalBoardItem } from './personal-board-contract';
import type { CollaborationView } from './personal-collaboration-contract';
import type { CollaborationDelivery, CollaborationProjection } from './personal-collaboration-service';
import type { SyncState } from './delivery-journal';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep the old whole-item signature readable across upgrades. Never persist old
// titles, role names, requirements, paths or report contents in a seen marker.
function legacySignature({ id: _, ...item }: PersonalBoardItem, deliveries?: readonly CollaborationDelivery[]) {
  if (!deliveries) return digest(item);
  return digest([item, deliveries.map((delivery) => [delivery.id, {
    version: delivery.version,
    required: delivery.required,
    priority: delivery.priority,
    excluded: delivery.excluded,
    roles: delivery.roles.map(({ role, state }) => [role, state]),
    label: delivery.label,
    verified: delivery.verified,
  }])]);
}

function signature(item: PersonalBoardItem, deliveries: readonly CollaborationDelivery[] = []) {
  return {
    executions: {} as Record<string, string>,
    status: digest([item.phase, item.statusLabel]),
    title: digest(item.title),
    owner: digest(item.owner),
    count: digest(item.executionCount),
    version: digest(deliveries.map(d => [d.id, d.version])),
    scope: digest(deliveries.map(d => [d.required, d.excluded])),
    priority: digest(deliveries.filter(d => d.priority.length).map(d => d.priority)),
    sync: digest(deliveries.map(d => d.roles.map(r => [r.role, r.state]))),
    progress: digest(deliveries.map(d => [d.label, d.roles.map(r => r.execution?.state)])),
    verification: digest(deliveries.flatMap(d => d.verified ? [d.verified] : [])),
    files: digest(deliveries.flatMap(d => [...(d.partial ?? []), ...(d.report ?? []).filter(file => file.version === d.version)])),
    summary: digest(item.scopeSummary ?? ''),
    updated: digest(item.updated),
  };
}
type Signature = ReturnType<typeof signature>;

export function fingerprints(live: CollaborationProjection) {
  const signatures = new Map(live.items.map(item => [item.id, signature(item, live.deliveryStates?.get(item.id))]));
  for (const [taskId, execution] of live.executions ?? []) {
    const current = signatures.get(execution.matterId);
    if (current) current.executions[digest(taskId)] = digest([execution.currentRunId, execution.statusLabel]);
  }
  return signatures;
}

const syncLabel: Record<SyncState, string> = {
  pending: '等待投递', sent: '已发送', received: '已收件', adopted: '已采用',
  verified: '已核验', unknown: '待核对', failed: '投递失败', suspended: '已暂停',
};

function reasons(before: Signature, after: Signature, item: PersonalBoardItem, deliveries?: readonly CollaborationDelivery[]) {
  const result: string[] = [];
  const current = deliveries?.length === 1 ? deliveries[0] : undefined;
  if (before.status !== after.status) result.push('状态变为「' + item.statusLabel + '」');
  if (before.title !== after.title) result.push('事项名称已更新');
  if (before.owner !== after.owner) result.push('负责人变为「' + item.owner + '」');
  if (before.count !== after.count) result.push('分工数量变为 ' + item.executionCount + ' 项');
  if (before.version !== after.version) result.push(current ? '交付更新至第 ' + current.version + ' 版' : '交付版本有变化');
  if (before.scope !== after.scope) result.push('交付范围有变化');
  if (before.priority !== after.priority) result.push('交付顺序有变化');
  if (before.sync !== after.sync) {
    const roles = current?.roles.map(r => (r.role === 'build' ? '开发' : '验收') + syncLabel[r.state]);
    result.push(roles?.length ? '分工同步更新，' + roles.join('、') : '分工同步状态有变化');
  }
  if (before.progress !== after.progress && before.status === after.status) result.push('执行进度有变化');
  if (before.verification !== after.verification) result.push(current?.verified ? '本版已核验' : '核验结果有变化');
  if (before.files !== after.files) result.push('交付文件有变化');
  if (!result.length && before.summary !== after.summary) result.push('交付说明有变化');
  return result;
}

export function changesSince(live: CollaborationProjection, signatures: Map<string, Signature>, serialized: string) {
  const prior = new Map<string, Signature | string>(JSON.parse(serialized));
  const changes: CollaborationView['changes'] = [];
  const changedExecutions = new Map<string, string[]>();
  for (const [taskId, execution] of live.executions ?? []) {
    const id = execution.matterId;
    const before = prior.get(id);
    const key = digest(taskId);
    if (!before || typeof before === 'string' || !before.executions?.[key] ||
        before.executions[key] === signatures.get(id)?.executions[key]) continue;
    const labels = changedExecutions.get(id) ?? [];
    labels.push('分工「' + execution.title + '」进度更新，当前' + execution.statusLabel);
    changedExecutions.set(id, labels);
  }
  // Only walk still-visible matters. Removed and private items leave no tombstone.
  for (const item of live.items) {
    const { id, title, statusLabel, scopeSummary } = item;
    const before = prior.get(id);
    const after = signatures.get(id)!;
    const deliveries = live.deliveryStates?.get(id);
    let details: string[];
    if (!before) details = ['上次查看时未列出此事项'];
    else if (typeof before === 'string') {
      if (before === legacySignature(item, deliveries)) continue;
      details = ['旧记录只保留了整体摘要，无法区分变化项'];
    } else {
      details = reasons(before, after, item, deliveries);
      if (item.executionCount > 1 || !details.length) details.push(...(changedExecutions.get(id) ?? []));
      if (!details.length && before.updated === after.updated) continue;
      if (!details.length) details.push('事项更新时间有变化');
    }
    changes.push({ id, title, statusLabel, ...(scopeSummary && { scopeSummary }),
      kind: before ? 'updated' : 'new', reasons: details });
  }
  return changes;
}
