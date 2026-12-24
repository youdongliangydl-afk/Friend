import { lstatSync, realpathSync } from 'node:fs';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { readTranscript } from './engine-history';
import type { Message } from './shared';
import type { TraceRow } from './trajectory-types';
import {
  argumentsSummary,
  childReference,
  clip,
  count,
  duration,
  excerpt,
  publicName,
  receiptSummary,
  record,
  userSummary,
} from './trajectory-summary';

type Activity = {
  internal: Set<string>;
  running: readonly Message[];
  modelAt?: number;
};
type Source = Activity & {
  file: string;
  dataDir: string;
  workspace: string;
  piSessionId: string;
  allowChild: (id: string, taskId?: string) => boolean;
};
type Link = NonNullable<ReturnType<typeof childReference>>;
const maxRows = 1000;
const maxFileBytes = 64 * 1024 * 1024;

function time(value: number, fallback: string) {
  return count(value) ? value : Date.parse(fallback) || 0;
}

function summary(detail: string) {
  const text = clip(detail.replace(/\s+/g, ' ').trim(), 160);
  return { text, ...(detail !== text && { detail }) };
}

function toolSummary(args: string, result: string) {
  const text = [clip(args.replace(/\s+/g, ' '), 84), clip(result, 70)].filter(Boolean).join(' → ');
  return { text, detail: [args && '参数  ' + args, '回执  ' + result].filter(Boolean).join('\n') };
}

function modelUsage(value: unknown): TraceRow['usage'] {
  const { input, output, cacheRead, cacheWrite } = record(value);
  if (!count(input) || !count(output) || !count(cacheRead) || !count(cacheWrite)) return;
  const inputTokens = input + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return;
  return { inputTokens, cachedTokens: cacheRead };
}

function isChild(tool: string) {
  return (
    ['spawn_agent', 'wait_agent', 'send_message', 'stop_agent'].includes(tool) ||
    /^(?:team_)?task_/.test(tool)
  );
}

type Receipt = { entryId: string; result: ToolResultMessage };
function matchCalls(branch: readonly SessionEntry[]) {
  const requests = new Map<string, ToolCall>();
  const receipts = new Map<ToolCall, Receipt>();
  const linked = new Set<string>();
  // Call ids can be reused after a retry. Pair with the pending request, never
  // with a global last-by-id result from another assistant step or user turn.
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    const m = entry.message;
    if (m.role === 'assistant' || m.role === 'user') requests.clear();
    if (m.role === 'assistant') {
      for (const part of m.content) if (part.type === 'toolCall') requests.set(part.id, part);
    }
    if (m.role === 'toolResult') {
      const call = requests.get(m.toolCallId);
      if (call && call.name === m.toolName) {
        requests.delete(call.id);
        receipts.set(call, { entryId: entry.id, result: m });
        linked.add(entry.id);
      }
    }
  }
  return { requests, receipts, linked };
}

function project(branch: readonly SessionEntry[], live: Activity) {
  const { requests, receipts, linked } = matchCalls(branch);
  const rows: TraceRow[] = [];
  const links = new Map<string, Link>();
  let turn = 0,
    step = 0,
    truncated = false;
  const scope = new Set<string>();
  const running = new Map(live.running.map((m) => [m.callId, m]));
  const add = (row: Omit<TraceRow, 'turn'>) => {
    rows.push({ ...row, turn: Math.max(1, turn) });
    if (rows.length > 2 * maxRows) {
      rows.splice(0, maxRows);
      truncated = true;
    }
  };

  function tool(id: string, at: number, receipt?: Receipt, call?: ToolCall) {
    const result = receipt?.result;
    const name = publicName(call?.name ?? result?.toolName) ?? '工具';
    const pending = call && requests.get(call.id) === call && running.get(call.id);
    const executing = pending && pending.tool === name ? pending : undefined;
    const details = record(result?.details);
    const status = result ? receiptSummary(result) : executing ? '执行中' : '暂无回执';
    const args = argumentsSummary(name, call?.arguments);
    const messageId = receipt?.entryId;
    const link = result && childReference(result);
    if (link) links.set(id, link);
    add({
      id,
      kind: isChild(name) ? 'child' : 'tool',
      label: name,
      at: executing?.at ?? (count(details.startedAt) ? details.startedAt : at),
      ...toolSummary(args, status),
      ...duration(result?.durationMs ?? details.durationMs),
      ...(result?.isError && { error: true }),
      ...(executing && { running: true }),
      ...(messageId && { messageId }),
    });
    if (!result) return;
    const completed = time(result.timestamp, '');
    if (name === 'read_skill' && !result.isError) {
      const skill = publicName(record(details.skill).name) ?? publicName(call?.arguments?.skillName);
      if (skill)
        add({ id: id + ':skill', at: completed, kind: 'context', label: '技能', text: '已读取 ' + skill });
    }
    result.nestedCalls?.calls.forEach((nested, index) => {
      const label = publicName(nested.name) ?? '工具';
      const args = count(nested.argumentsBytes)
        ? `参数 ${nested.argumentsBytes} B`
        : argumentsSummary(label, nested.arguments);
      const result = nested.status === 'ok' ? '成功' : nested.status === 'error' ? '失败' : '未完成';
      add({
        id: id + ':nested:' + index,
        kind: 'tool',
        label,
        depth: 1,
        // Pi records nested durations, not their wall times. Do not invent a start time.
        at: 0,
        ...duration(nested.durationMs),
        ...toolSummary(args, result),
        ...(nested.status === 'error' && { error: true }),
        ...(messageId && { messageId }),
      });
    });
  }

  for (const entry of branch) {
    const { id, timestamp } = entry;
    if (!publicName(id)) throw Error('无效的轨迹标识');
    if (entry.type === 'compaction') {
      const tokens = count(entry.tokensBefore) ? ` · 压缩前 ${entry.tokensBefore} tokens` : '';
      add({
        id,
        at: Date.parse(timestamp) || 0,
        kind: 'context',
        label: '压缩',
        text: '已压缩上下文' + tokens,
      });
    }
    if (entry.type !== 'message') continue;
    const m = entry.message;
    const at = time(m.timestamp, timestamp);
    if (m.role === 'system') {
      const sections = m.sections;
      if (m.content || sections?.preamble) {
        add({ id, at, kind: 'system', label: '系统', text: '系统指令已载入' });
      }
      const project = sections?.project_context;
      if (project !== undefined) {
        const file = project?.match(
          /<project_instructions path="[^"\n]*\/(AGENTS(?:\.override)?\.md|CLAUDE\.md)">/,
        )?.[1];
        add({
          id: id + ':project',
          at,
          kind: 'context',
          label: '项目说明',
          text: project === null ? '已移除项目说明' : '已加载项目说明' + (file ? ' · ' + file : ''),
        });
      }
      if (m.toolsAdded?.length || m.toolsRemoved?.length) {
        for (const item of m.toolsRemoved ?? []) scope.delete(item.name);
        for (const item of m.toolsAdded ?? []) if (publicName(item.name)) scope.add(item.name);
        const names = [...scope].join('、');
        add({
          id: id + ':scope',
          at,
          kind: 'context',
          label: '工具范围',
          ...summary(clip(`已声明 ${scope.size} 个工具` + (names ? '\n' + names : ''), 2400)),
        });
      }
    } else if (m.role === 'user') {
      if (live.internal.has(id) || record(record(m).forestTrace).internal === true) {
        add({ id, at, kind: 'context', label: '任务事件', text: '后台任务更新' });
        continue;
      }
      turn++;
      step = 0;
      const { preview, origin, sources } = userSummary(m);
      add({ id, at, kind: 'user', label: origin, ...summary(preview), messageId: id });
      if (sources) add({ id: id + ':sources', at, kind: 'context', label: '输入来源', text: sources });
    } else if (m.role === 'assistant') {
      const calls = m.content.filter((part) => part.type === 'toolCall');
      const failed = ['error', 'length', 'aborted'].includes(m.stopReason);
      const final = m.stopReason === 'stop' && !calls.length;
      // Never forward intermediate prose, reasoning blocks, signatures, provider errors or deltas.
      const text = final
        ? excerpt(
            m.content
              .filter((part) => part.type === 'text')
              .map((p) => p.text)
              .join(''),
          )
        : '';
      const description =
        m.stopReason === 'error'
          ? '模型请求失败'
          : m.stopReason === 'aborted'
            ? '已中止'
            : m.stopReason === 'length'
              ? '已达到输出上限'
              : calls.length
                ? `发起 ${calls.length} 个工具调用`
                : '无公开文本';
      const usage = modelUsage(m.usage);
      add({
        id,
        at,
        kind: 'assistant',
        label: '助手 · 步骤 ' + ++step,
        ...summary(text || description),
        ...duration(m.durationMs),
        ...(failed && { error: true }),
        ...(text && { messageId: id }),
        ...(usage && { usage }),
      });
      calls.forEach((call, i) => {
        const receipt = receipts.get(call);
        tool(
          id + ':call:' + i,
          receipt ? time(receipt.result.timestamp, timestamp) : Date.parse(timestamp) || 0,
          receipt,
          call,
        );
      });
    } else if (m.role === 'toolResult' && !linked.has(id)) {
      tool(id, at, { entryId: id, result: m });
    }
  }
  if (count(live.modelAt) && !rows.some((r) => r.kind === 'assistant' && r.at === live.modelAt)) {
    add({
      id: 'active:' + live.modelAt,
      at: live.modelAt,
      kind: 'assistant',
      label: '助手 · 步骤 ' + (step + 1),
      text: '生成中',
      running: true,
    });
  }
  if (truncated || rows.length > maxRows) {
    rows.splice(0, rows.length - maxRows + 1);
    rows.unshift({
      id: 'trace:limit',
      at: 0,
      turn: rows[0].turn,
      kind: 'system',
      label: '显示范围',
      text: '仅展示最近的轨迹，早期记录已省略',
    });
  }
  const visible = new Set(rows.map((r) => r.id));
  for (const id of links.keys()) if (!visible.has(id)) links.delete(id);
  return { rows, links };
}

/** On-demand, one-entry cache of the sanitized projection only. Do not retain the transcript. */
export class TrajectoryReader {
  private latest?: ReturnType<typeof project> & { key: string };

  read(source: Source): TraceRow[] {
    const { file, dataDir, workspace, piSessionId, modelAt, running, internal } = source;
    try {
      if (realpathSync.native(dataDir) !== dataDir) throw Error();
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile()) throw Error();
      if (stat.size > maxFileBytes) throw new RangeError('size');
      const key = JSON.stringify([
        file,
        dataDir,
        workspace,
        piSessionId,
        ...[stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].map(String),
        modelAt,
        running.map(({ callId, tool, at }) => [callId, tool, at]),
        [...internal],
      ]);
      if (this.latest?.key !== key) {
        const { branch } = readTranscript(file, dataDir, workspace, piSessionId);
        this.latest = { key, ...project(branch, source) };
      }
      const { links, rows } = this.latest;
      return rows.map((row) => {
        const link = links.get(row.id);
        return link && source.allowChild(link.id, link.taskId) ? { ...row, childId: link.id } : { ...row };
      });
    } catch (error) {
      if (error instanceof RangeError && error.message === 'size')
        throw Error('会话记录超过 64 MiB，无法展示轨迹');
      // JSON parser errors may echo fragments of the underlying transcript.
      throw Error('轨迹记录不完整或无法读取');
    }
  }
}
