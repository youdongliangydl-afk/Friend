import type { Message, ToolActivity } from './shared';

// Built-in identifiers come from the Pi tool registrations. No classification of user text.
function category(tool: string) {
  switch (tool) {
    case 'list':
    case 'read':
    case 'read_image':
      return '内置文件读取';
    case 'grep':
      return '内置文件检索';
    case 'write':
    case 'edit':
      return '内置文件写入';
    case 'academic_search':
    case 'web_search':
      return '内置联网检索';
    case 'fetch_url':
      return '内置网页读取';
    case 'start_job':
    case 'list_jobs':
    case 'read_job':
    case 'stop_job':
    case 'run_shell':
    case 'run_tests':
    case 'bash':
      return '终端命令';
    case 'mcp_call':
    case 'tool_search':
      return '扩展工具';
    case 'update_plan':
    case 'confirm_plan':
      return '内置计划管理';
    default:
      return '其他工具';
  }
}
// Count only the selected run's actual receipts, even when task_inspect excerpts the last 16 messages.
export function runActivity(messages: Message[]): ToolActivity[] {
  const result = new Map<string, ToolActivity>();
  for (const m of messages) {
    if (m.role !== 'tool' || m.running || !m.tool) continue;
    const item = result.get(m.tool) ?? { tool: m.tool, category: category(m.tool), count: 0, failed: 0 };
    item.count++;
    if (m.error) item.failed++;
    result.set(m.tool, item);
  }
  return [...result.values()];
}
