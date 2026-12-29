import type { Message, Pending, Session } from './shared';
import { toolName } from './tool-labels';

interface Activity {
  pending: ReadonlyMap<string, Pending>;
  messages: readonly Message[];
  compacting: boolean;
  delta: string;
}

const approvalLabels = {
  write: '待批准文件写入',
  delete: '待批准删除',
  execute: '待批准命令执行',
  external: '待批准外部访问',
  plan: '待确认计划',
};

/** Read only the live worker. Never copy arguments, model output, titles,
 * paths, or question details into a background conversation's summary. */
export function workActivityLabel(session: Session, live: Activity) {
  if (session.kind !== 'chat' || session.taskId || session.managed || session.isChild || session.takeover ||
      session.delegationRoot || session.projectDiagnosis || session.detachedAssignment ||
      session.privateAssignmentHistory || session.reclaimedFork || session.archived) return;
  if (session.status === 'waiting') {
    const request = live.pending.values().next().value;
    if (!request) return;
    if (request.kind !== 'approval') return '待回复问题';
    if (request.previousProject && request.risk === 'write') return '待批准原项目写入';
    return request.risk ? approvalLabels[request.risk] : '等待批准';
  }
  if (session.status !== 'running') return;
  if (live.compacting) return '正在压缩上下文';
  if (live.delta) return '正在生成回复';
  for (let i = live.messages.length - 1; i >= 0; i--) {
    const message = live.messages[i];
    if (message.role === 'user' || message.priorWorkspace) break;
    if (message.role !== 'tool' || !message.running || !message.tool) continue;
    const label = toolName(message.tool);
    return typeof label === 'string' && label !== message.tool ? '正在' + label : '正在使用工具';
  }
}
