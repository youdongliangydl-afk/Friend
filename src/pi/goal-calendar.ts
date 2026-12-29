import type { Goal } from './companion-contract';

export const DAY_MS = 86_400_000;

/** A date picked in the local calendar recurs at the same wall time.
 * Keep elapsed-day arithmetic for existing goals and old clients. */
export function nextGoalDate(goal: Pick<Goal, 'due' | 'cadenceDays' | 'calendarSchedule'>, periods = 1) {
  if (!goal.calendarSchedule) return goal.due + periods * goal.cadenceDays * DAY_MS;
  if (!periods) return goal.due;
  const date = new Date(goal.due);
  return date.setDate(date.getDate() + periods * goal.cadenceDays);
}
