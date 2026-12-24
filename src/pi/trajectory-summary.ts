import type { ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { readQuote } from './message-quote';
import { safeReadTargetPath } from './shared';

const hidden = '[已隐藏]';
const sensitive =
  /-----BEGIN |\b(?:Bearer|Basic)\s+|(?:authorization|api[-_ ]?key|token|secret|session[-_]?id|cookie|password|passwd|headers?|x-[\w-]+|pwd|密钥|口令|密码)["']?\s*[:=：]|\b(?:[spr]k-|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{6,}|\bdata:[^\s,]{0,120},|[\w+/=-]{64,}|<\/?(?:think(?:ing)?|reasoning|analysis|system|developer|project_instructions)\b|(?:thinking|reasoning|thought)[_-]?(?:content|signature)\b|[\x00-\x08\x0e-\x1f]/i;

export function clip(value: string, n: number) {
  return value.length <= n ? value : value.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// Hide the entire excerpt on a match: a header or quoted secret may span several lines.
export function excerpt(text: string) {
  const preview = text.slice(0, 4096);
  if (sensitive.test(preview)) return hidden;
  return clip(
    preview
      .replace(/\b\w+:\/\/[^\s]+/g, '[链接]')
      .replace(/\p{Cf}/gu, '')
      .trim(),
    1200,
  );
}

export function publicName(name: unknown) {
  return typeof name === 'string' && /^[\w.-]{1,64}$/.test(name) && !sensitive.test(name) ? name : undefined;
}

export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function duration(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? { durationMs: value } : {};
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function userSummary(message: UserMessage) {
  const { forestTrace, forestMaterials, forestTaskOrigin } = record(message);
  const flags = record(forestTrace);
  const content = message.content;
  const text =
    typeof content === 'string' ? content : (content.find((part) => part.type === 'text')?.text ?? '');
  const materials = record(forestMaterials);
  const files = Array.isArray(materials.files) ? materials.files.length : 0;
  // Only the prefix before Pi's saved attachment boundary is authored text.
  const limit = forestMaterials === undefined ? text.length : materials.length;
  const valid = count(limit) && limit <= text.length;
  const body = valid ? readQuote(message, text.slice(0, limit)) : undefined;
  const sources = [
    files && `附件 ${files} 个`,
    body?.replyTo && '引用消息',
    flags.context && '任务上下文',
    flags.recall && '记忆召回',
  ]
    .filter(Boolean)
    .join(' · ');
  const origin =
    forestTaskOrigin === 'assistant'
      ? '助理派发'
      : forestTaskOrigin === 'scheduled'
        ? '定时触发'
        : forestTaskOrigin === 'retry'
          ? '任务补跑'
          : '用户输入';
  const preview =
    !body || flags.sensitive || /\[(?:附件资料|事项参考资料|图片附件|事项图片资料) /.test(body.text)
      ? hidden
      : excerpt(body.text);
  return { origin, preview: preview || (files ? '发送附件' : '无文字内容'), sources };
}

// Never stringify arbitrary arguments. Scripts, command lines, URLs, search strings,
// prompts and MCP payloads can contain keys, private files or whole conversations.
const commands = new Set([
  'git',
  'ls',
  'pwd',
  'cat',
  'node',
  'npm',
  'pnpm',
  'python',
  'python3',
  'rg',
  'find',
  'echo',
  'printf',
  'test',
  'bash',
  'sh',
  'zsh',
  'curl',
]);
export function argumentsSummary(name: string, value: unknown) {
  const args = record(value);
  const fields: string[] = [];
  if (['read', 'write', 'edit', 'grep', 'list', 'read_image'].includes(name)) {
    if (args.path === '.' || safeReadTargetPath(args.path))
      fields.push('path=' + clip(excerpt(args.path), 100));
  }
  if (name === 'read_batch' && Array.isArray(args.paths))
    fields.push('文件 ' + new Set(args.paths).size + ' 份');
  if (name === 'spawn_agent' && Array.isArray(args.readFiles))
    fields.push('只读 ' + args.readFiles.length + ' 份文件');
  if (name === 'read_skill' && publicName(args.skillName)) fields.push('skillName=' + args.skillName);
  if ((name === 'run_shell' || name === 'start_job') && typeof args.command === 'string') {
    const executable = /^\s*([\w.-]+)(?:\s|$)/.exec(args.command)?.[1];
    fields.push(
      'command=' +
        (executable && commands.has(executable) ? executable + ' · ' : '') +
        args.command.length +
        ' 字符',
    );
  }
  if (name === 'spawn_agent' && typeof args.title === 'string')
    fields.push('title=' + clip(excerpt(args.title), 80));
  for (const key of ['code', 'query', 'content', 'prompt', 'text', 'question']) {
    const item = args[key];
    if (typeof item === 'string') fields.push(`${key}=${item.length} 字符`);
  }
  for (const key of ['offset', 'maxChars', 'timeoutMs', 'limit']) {
    if (count(args[key])) fields.push(`${key}=${args[key]}`);
  }
  if (!fields.length && value !== undefined) {
    const size = Object.keys(args).length;
    fields.push(size ? `${size} 个参数` : '无参数');
  }
  return fields.join(' · ');
}

const statuses = new Map([
  ['error', '失败'],
  ['rejected', '被拒绝'],
  ['superseded', '已失效'],
  ['cancelled', '已取消'],
  ['conflict', '冲突'],
  ['unknown', '结果未确认'],
]);
export function receiptSummary(message: ToolResultMessage) {
  const details = record(message.details);
  const status = typeof details.status === 'string' ? statuses.get(details.status) : undefined;
  const result = [status ?? (message.isError ? '失败' : '成功')];
  if (Number.isSafeInteger(details.exitCode)) result.push('退出码 ' + details.exitCode);
  if (count(details.httpStatus)) result.push('HTTP ' + details.httpStatus);
  if (count(details.size)) result.push(details.size + ' B');
  if (count(details.bytes)) result.push(details.bytes + ' B');
  if (details.applied === true) result.push('已写入');
  if (Array.isArray(details.matches)) result.push(details.matches.length + ' 项匹配');
  if (Array.isArray(details.entries)) result.push(details.entries.length + ' 项');
  if (Array.isArray(details.sources)) result.push(details.sources.length + ' 个来源');
  if (details.truncated === true) result.push('已截断');
  const nested = message.nestedCalls;
  if (nested) result.push(`记录 ${nested.calls.length} 个子调用${nested.complete ? '' : '（不完整）'}`);
  if (result.length === 1) {
    const length = message.content.reduce((n, item) => n + (item.type === 'text' ? item.text.length : 0), 0);
    if (length) result.push(`回执 ${length} 字符`);
  }
  return result.join(' · ');
}

// Only these remote tools return a trusted association. Validate it against the
// host's current delegation graph before allowing navigation, even on cache hits.
export function childReference(message: ToolResultMessage) {
  const task = message.toolName.startsWith('task_');
  if (
    message.isError ||
    (!task && !['spawn_agent', 'wait_agent', 'stop_agent', 'send_message'].includes(message.toolName))
  )
    return;
  const part = message.content[0];
  if (part?.type !== 'text' || part.text.length > 65536) return;
  try {
    const value = record(JSON.parse(part.text));
    const id = publicName(task ? value.sessionId : value.id);
    const taskId = task ? publicName(value.taskId) : undefined;
    if (id && (!task || taskId)) return { id, taskId };
  } catch {
    // Some historical or failed receipts were plain text.
  }
}
