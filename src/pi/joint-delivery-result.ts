import type { DeliveryProgress } from './delivery-journal';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from './personal-delivery';

/** Both roles belong to one deliverable, even when they reach review in
 * different turns. Only compare members of the same frozen report. */
export function sameJointVersion(a: PersonalDeliveryItem, b: PersonalDeliveryItem) {
  const x = a.delivery, y = b.delivery;
  return !!x && !!y && !!a.matterId && a.matterId === b.matterId &&
    !!x.id && x.id === y.id && Number.isSafeInteger(x.version) && x.version > 0 && x.version === y.version &&
    ((x.role === 'build' && y.role === 'check') || (x.role === 'check' && y.role === 'build')) &&
    !!a.taskId && !!b.taskId && a.taskId !== b.taskId &&
    !!a.sessionId && !!b.sessionId && a.sessionId !== b.sessionId &&
    !!a.runId && !!b.runId && a.runId !== b.runId && x.retained === y.retained &&
    Array.isArray(x.required) && !!x.required.length && JSON.stringify(x.required) === JSON.stringify(y.required) &&
    JSON.stringify(x.priority) === JSON.stringify(y.priority) &&
    JSON.stringify(x.excluded) === JSON.stringify(y.excluded);
}

/** The completed step keeps its real run status. It is not an independently
 * accepted output if its required counterpart rejected this same version. */
export function unacceptedSteps(report: PersonalDeliveryReport) {
  const groups = new Map<string, PersonalDeliveryItem[]>();
  for (const item of report.items) {
    if (!item.delivery) continue;
    const key = JSON.stringify([item.matterId, item.delivery.id, item.delivery.version]);
    const rows = groups.get(key) ?? [];
    rows.push(item);
    groups.set(key, rows);
  }
  const blocked = new Set<PersonalDeliveryItem>();
  for (const rows of groups.values()) {
    if (rows.length !== 2 || !sameJointVersion(rows[0], rows[1])) continue;
    const failed = rows.find(item => item.status === 'failed');
    const done = rows.find(item => (item.status ?? 'done') === 'done');
    if (failed && done) blocked.add(done);
  }
  return blocked;
}

/** The live projection already joins by delivery, authority and current run.
 * A missing/stale participant has no execution, so never infer its result. */
export function rejectedJointVersion(delivery?: DeliveryProgress) {
  const roles = delivery?.roles;
  return !!delivery?.id && !delivery.verified && roles?.length === 2 &&
    roles.some(r => r.role === 'build') && roles.some(r => r.role === 'check') &&
    roles.some(r => r.execution?.state === 'failed') &&
    roles.some(r => r.execution?.state === 'done');
}

export const jointFailureLabel = '联合验收未通过';
