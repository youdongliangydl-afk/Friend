import type { CompanionAlert, CompanionView, Goal, GoalRecap } from '../companion-contract';
import { goalWhen } from './goal-proposal';

type RecapRow = {goal:Goal; summary:string};
export type RecapEntry = {
  kind:'alert'; alert:CompanionAlert; id:string; at:number;
  recap:{rows:RecapRow[]; unread:string[]};
};

function summary(goal:Goal, recap:GoalRecap, at:number) {
  const coalesced = goal.scheduleLog?.find(log => log.kind === 'coalesced' && log.at >= at && log.from === recap.due);
  const delivered = goal.results.some(result => result.at >= at && result.evidence?.goalVersion === recap.version);
  const state = goal.state === 'paused' ? '当前已暂停。'
    : goal.state !== 'active' ? '当前已停止跟进。'
    : goal.followup === 'progress' ? '等你更新实际进展。'
    : goal.due > at ? '下次跟进 ' + goalWhen(goal.due) + '。' : '请核对跟进状态。';
  const note = recap.expired ? '已超过截止时间，保留记录，没有补做。'
    : coalesced ? `已将 ${coalesced.count} 次到期回顾合并为一次跟进。`
    : delivered ? '已补做一次跟进，资料已保存。'
    : `离开时错过 ${recap.count} 次跟进。`;
  return note + state;
}

/** Group recovery receipts in the chat projection only. Removing a goal also
 * removes its row. A receipt has no model output or permission of its own. */
export function goalRecaps(view:CompanionView) {
  const goals = new Map(view.goals.map(goal => [goal.id,goal]));
  const alerts = new Map(view.alerts.map(alert => [alert.id,alert]));
  const batches = new Map<string,RecapEntry>();
  const folded = new Set<string>();
  for (const event of view.alerts) {
    const recap = event.goalRecap;
    const goal = event.target && goals.get(event.target);
    if (!recap || !goal) continue;
    const id = 'goal-recap-' + recap.batch;
    let entry = batches.get(id);
    if (!entry) {
      entry = {kind:'alert', id:'companion-alert-' + id, at:event.at,
        alert:{id, at:event.at, title:'离线期间的跟进回顾', text:'', read:true, category:'goal', priority:'normal'},
        recap:{rows:[], unread:[]}};
      batches.set(id, entry);
    }
    entry.recap.rows.push({goal, summary:summary(goal,recap,event.at)});
    // Preserve the real alert's read state without showing the same event twice.
    for (const reason of recap.expired ? ['deadline'] : ['blocked','unknown']) {
      const notice = alerts.get(`goal-${goal.id}-${reason}-${recap.version+1}`);
      if (!notice || notice.at < event.at || notice.target !== goal.id) continue;
      folded.add(notice.id);
      if (!notice.read) entry.recap.unread.push(notice.id);
      if (!recap.expired) entry.recap.rows.at(-1)!.summary += notice.text;
    }
  }
  for (const {alert, recap} of batches.values()) {
    alert.text = recap.rows.map(row => row.goal.title + '　' + row.summary).join('\n');
    alert.read = !recap.unread.length;
    if (recap.rows.length === 1) alert.target = recap.rows[0].goal.id;
  }
  return {entries:[...batches.values()], folded};
}
