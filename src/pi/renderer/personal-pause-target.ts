import type { MatterGroup } from './assistant-desk';
import { matterName } from './personal-matter-view';

type Reference = { id: string; matter?: boolean; file?: boolean; invalid?: boolean };

/** Only a main-process grant can make a running matter actionable. A historical
 * browse target is intentionally not an input to this function. */
export function personalPauseTarget(groups: readonly MatterGroup[], reference?: Reference) {
  if (reference && (!reference.matter || reference.file || reference.invalid || !reference.id.startsWith('matter:')))
    return;
  const eligible = groups.flatMap(group => {
    if (!group.id || group.key !== 'matter:' + group.id || (reference && group.key !== reference.id)) return [];
    const active = group.tasks.filter(task => task.status === 'running' && !task.takeover);
    const task = active.length === 1 ? active[0] : undefined;
    if (!task?.pauseTicket || task.matterId !== group.id || !task.currentRunId ||
        task.pausePending || task.pausedByOwner || task.needsVerification || task.pending.length) return [];
    return [{
      title: matterName(group), ticket: task.pauseTicket, taskId: task.id, runId: task.currentRunId,
      ...(reference && { matterId: group.id }),
    }];
  });
  return eligible.length === 1 ? eligible[0] : undefined;
}
