import type { Message, View } from '../shared';
import { planOf, toolName, toolStatus } from './progress';
import { traceTarget } from './trace-summary';
import { isAppliedFileChange } from './workbench-diff-model';
import { checkEvidence } from './work-issue-model';

export type ExecutionTurn = { request: Message; tools: Message[]; answer?: Message };

// A plan and its writes belong to one request. In particular do not resurrect
// the previous plan in the gap between submitting a new request and its echo.
export function executionTurns(messages: Message[]) {
  const turns = new Map<string, ExecutionTurn>();
  let current: ExecutionTurn | undefined;
  for (const row of messages) {
    if (row.priorWorkspace || row.backgroundStart !== undefined) {
      current = undefined;
      continue;
    }
    if (row.role === 'user') {
      current = { request: row, tools: [] };
      turns.set(row.id, current);
    } else if (current && row.role === 'tool') {
      current.tools.push(row);
      current.answer = undefined;
    } else if (current && row.finalAnswer && !row.error && !row.running) {
      current.answer = row;
    }
  }
  return { turns, current };
}

export function executionPlan(turn?: ExecutionTurn) {
  return planOf(turn?.tools.findLast(m => (m.tool === 'update_plan' || m.tool === 'confirm_plan') &&
    !!m.planSteps?.length && !m.running && !m.error && (!m.outcome || m.outcome === 'ok')));
}

export function executionProgress(view: View, current?: ExecutionTurn) {
  const turn = view.submission && !view.submission.recorded ? undefined : current;
  const plan = executionPlan(turn);
  const index = plan.findIndex(s => s.status === 'in_progress');
  const count = index >= 0 ? index + 1 : plan.filter(s => s.status === 'completed').length;
  const pending = view.pending[0];
  const tool = turn?.tools.findLast(m => m.running);
  const label = pending ? (pending.kind === 'approval' ? '等待批准' : '等待回复') + ' · ' + pending.title
    : view.session.status === 'starting' ? '正在启动会话'
    : !turn && view.submission ? '正在发送消息'
    : index >= 0 ? plan[index].text
    : tool ? toolName(tool.tool) + (tool.file ? ' · ' + tool.file : '')
    : view.delta ? '正在回复' : '正在处理';
  return { label, count, total: plan.length, current: index >= 0, turn };
}

export function executionClock(at: number) {
  const time = new Date(at);
  return Number.isFinite(time.getTime()) ? time.toLocaleTimeString('zh-CN', { hour12: false }) : '时间未知';
}

export function executionEvents(turn: ExecutionTurn | undefined, pending: View['pending']) {
  return (turn?.tools ?? []).map(row => {
    const name = toolName(row.tool);
    const status = toolStatus(row, pending);
    const state = row.running ? 'active'
      : row.error || (row.exitCode != null && row.exitCode !== 0) || row.termination ||
        (row.outcome && row.outcome !== 'ok') || status !== '已完成' ? 'issue' : 'normal';
    const target = row.file || row.command || row.planSteps?.find(s => s.status === 'in_progress')?.text ||
      traceTarget(row) || '';
    const time = executionClock(row.startedAt ?? row.at);
    return { row, name, status: state === 'issue' && status === '已完成' ? '待核实' : status,
      target, time, state, changed: isAppliedFileChange(row) };
  });
}

export type ExecutionEvent = ReturnType<typeof executionEvents>[number];
export type ExecutionFilter = 'all' | 'issue' | 'changed';

export function filterEvents(events: ExecutionEvent[], filter: ExecutionFilter, query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return events.filter(event => {
    if (filter === 'issue' && event.state !== 'issue') return false;
    if (filter === 'changed' && !event.changed) return false;
    if (!terms.length) return true;
    const { row, name, status, time, target } = event;
    const text = [name, row.tool, status, time, target, ...(row.steps ?? []),
      ...(row.planSteps?.map(s => s.text) ?? [])].join('\n').toLowerCase();
    return terms.every(term => text.includes(term));
  });
}

export function executionScope(view: View, turn: ExecutionTurn) {
  let test: Message | undefined;
  for (const row of turn.tools) {
    if (isAppliedFileChange(row) || row.tool === 'run_shell' || row.tool === 'start_job') test = undefined;
    if (row.tool === 'run_tests') test = row;
  }
  if (!test) return '本轮没有可对应当前改动的项目测试回执';
  const check = checkEvidence({ ...view, messages: turn.tools }, test);
  if (check.status === 'passed') return '本次项目测试通过，仅覆盖当时运行的测试';
  if (check.status === 'failed') return '本次项目测试未通过，请核对原始记录';
  return '本轮项目测试尚无可确认的通过结果';
}
