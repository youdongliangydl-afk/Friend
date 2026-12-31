import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { classLabels, dataClasses, type DataClass } from './companion-contract';
import { defaultProvider, modelApi, nativeBaseUrl, type OpenAIConfig } from './model-config';

export type CompanionContext = { text: string; classes: readonly DataClass[]; current?: () => boolean };

// This binding identifies the configuration resident in the worker. It is never
// exposed as a profile identifier or stored with the user's grants.
export function companionModelRoute(config: OpenAIConfig, profileId: string) {
  return createHash('sha256').update(JSON.stringify([
    profileId,
    config.model,
    config.provider ?? defaultProvider,
    modelApi(config),
    nativeBaseUrl(config),
    config.modelProxy ?? '',
    Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    config.apiKey,
  ])).digest('hex');
}

export function companionData(...groups: (readonly DataClass[] | undefined)[]): DataClass[] {
  const needed = new Set(groups.flatMap(group => group ?? []));
  return dataClasses.filter(type => needed.has(type));
}

export function companionModelError(classes: readonly DataClass[]) {
  return '请在「设置 → 外部模型」允许当前服务使用「' +
    classes.map(type => classLabels[type]).join('、') + '」后重试。';
}

export const companionRouteChanged = '模型服务配置已变化。请在「设置 → 外部模型」核对授权后重试。';
export const companionContextChanged = '引用或感知范围已变化。请重新选择本次上下文后重试。';

const desktopTools = new Set(['doro_inbox', 'doro_update_draft', 'doro_follow_up',
  'doro_today', 'doro_task_template', 'project_progress', 'mcp_call', 'tool_search',
  'task_list', 'task_inspect', 'personal_followup', 'personal_revise', 'task_review', 'personal_review_copies', 'matter_control']);

export function companionToolData(name: string, args?: Record<string, unknown>): DataClass[] {
  if (name === 'remember' || name === 'doro_recall') return ['memory'];
  if (name === 'mac_screenshot') return ['apps', 'context', 'vision'];
  if (name === 'mac_cross_read') {
    const targets = args?.targets;
    const visual = !Array.isArray(targets) || targets.some(target => target?.visual === true);
    return visual ? ['apps', 'context', 'vision'] : ['apps', 'context'];
  }
  if (name === 'mac_apps' || name === 'mac_focus') return ['apps'];
  if (name.startsWith('mac_')) return ['apps', 'context'];
  if (name.startsWith('browser_') || name.startsWith('mail_') || desktopTools.has(name)) return ['apps'];
  return [];
}

export function companionToolContext({ messages }: TranscriptContext): DataClass[] {
  const calls = new Map<string, Record<string, unknown>>();
  const classes: DataClass[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall' && block.name === 'mac_cross_read') calls.set(block.id, block.arguments);
      }
    } else if (message.role === 'toolResult' && !message.isError) {
      classes.push(...companionToolData(message.toolName, calls.get(message.toolCallId)));
    }
  }
  return classes;
}

export function companionToolHistory(message: AgentMessage): AgentMessage {
  if ('forestPerception' in message && message.forestPerception === true) {
    // Preserve call/result pairing without carrying the previous provider's
    // summaries, tool arguments, reasoning, response references or diagnostics.
    const text = '历史屏幕感知。请依据当前权限和最新资料重新核对。';
    if (message.role === 'assistant') {
      const { role, api, provider, model, usage, timestamp } = message;
      const calls = message.content.flatMap(item => item.type === 'toolCall'
        ? [{ type: item.type, name: item.name, id: item.id, arguments: {} }] : []);
      return { role, api, provider, model, usage, timestamp, stopReason: calls.length ? 'toolUse' : 'stop',
        content: calls.length ? calls : [{ type: 'text', text }] };
    }
    if (message.role === 'toolResult') {
      const { role, toolName, toolCallId, timestamp } = message;
      return { role, toolName, toolCallId, timestamp, isError: true, content: [{ type: 'text', text }], details: {} };
    }
  }
  if (message.role !== 'toolResult' || !companionToolData(message.toolName).length) return message;
  return {
    ...message,
    isError: true,
    content: [{ type: 'text', text: '历史工具结果。请按当前授权重新查询。' }],
    details: {},
  };
}
