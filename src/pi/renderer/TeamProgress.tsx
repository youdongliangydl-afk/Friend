import type { Session } from '../shared';
import type { TeamTask } from '../team-board';
import { stepStatus } from './progress';

export function TeamProgress({ tasks, sessions }: { tasks: TeamTask[]; sessions: Session[] }) {
  const owners = new Map(sessions.map((s) => [s.id, s.title]));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const done = tasks.filter((task) => task.status === 'completed').length;
  return (
    <section aria-label="共享任务板">
      <p className="pwb-overview-empty">
        共享任务板 · {done}/{tasks.length}
      </p>
      <ul className="pwb-overview-steps">
        <li>
          <progress aria-label="共享任务进度" value={done} max={tasks.length} />
        </li>
        {tasks.map((task) => {
          const blockers = task.blocked_by.map((id) => byId.get(id)).filter((t) => t?.status !== 'completed');
          const [symbol, status] = stepStatus[task.status];
          const label =
            task.status === 'completed'
              ? status
              : task.submission
                ? '待验收'
                : task.review?.decision === 'return'
                  ? '待修改'
                  : status;
          return (
            <li key={task.id} data-state={task.status}>
              <span aria-label={label}>{symbol}</span>
              <div title={task.description}>
                {task.subject}
                <div>
                  <small>
                    {blockers.length ? '等待 ' + blockers.map((t) => t?.subject).join('、') : label}
                    {task.owner && ' · ' + (owners.get(task.owner) ?? '原负责人')}
                  </small>
                </div>
                {task.acceptance && (
                  <details className="pwb-task-review">
                    <summary>验收要求</summary>
                    <div>{task.acceptance}</div>
                    {task.submission && <p>交付依据 · {task.submission.evidence}</p>}
                    {task.review && (
                      <p>
                        {task.review.decision === 'accept' ? '已通过' : '退回修改'} · {task.review.note}
                      </p>
                    )}
                  </details>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
