import { isSkillName, MAX_SKILL_BYTES, type InstalledSkill } from '../core/skills';
import type { CapabilityDefinition } from './capability-types';
import { canOpenWorkRepository } from './work-repository-guard';
import type { Message, Session, View } from './shared';

export type LibrarySkill = InstalledSkill & { editable: boolean };
export type SkillRecipe = {
  name: string;
  description: string;
  instructions: string;
  sample: string;
  expectedHash?: string;
};
export type WorkDraft = { kind: 'skill'; recipe: SkillRecipe } | { kind: 'tool'; tool: CapabilityDefinition };
export type WorkSuggestion = { kind: 'suggestion'; reason: string };
export type WorkPreview = WorkDraft | WorkSuggestion;

export type ProjectSkillSummary = { path: string; name: string; enabled: boolean; description?: string; issue?: string };
export type ProjectSkillDetail = ProjectSkillSummary & { revision: string; files: string[] };
export type ProjectSkillAction =
  | { action: 'list' | 'find' }
  | { action: 'inspect'; path: string }
  | { action: 'enable' | 'disable' | 'draft'; path: string; revision: string }
  | { action: 'preview'; path: string; revision: string; file: string };

export type ProjectSkillRequest = { op: 'project'; id: string; workspace: string } & ProjectSkillAction;
export type ProjectSkillResponse =
  | { status: 'projectList'; items: ProjectSkillSummary[]; issues: string[] }
  | { status: 'projectDetail'; item: ProjectSkillDetail }
  | { status: 'projectPreview'; content: string }
  | { status: 'projectDraft'; text: string };

export function projectSkillSession(s: Session | undefined): s is Session {
  return canOpenWorkRepository(s) && workSkillSession(s);
}

export type WorkSkillRequest =
  | ProjectSkillRequest
  | { op: 'detail'; name: string; hash: string }
  | { op: 'confirm'; id: string; reply: string }
  | { op: 'trial'; id: string; reply: string; draft: WorkDraft }
  | { op: 'save'; id: string; reply: string; ticket: string };

export type WorkSkillResponse =
  | ProjectSkillResponse
  | { status: 'detail'; instructions: string }
  | { status: 'requested' }
  | { status: 'trial'; ticket: string; output: string }
  | { status: 'saved'; name: string; enabled: boolean };

export function workSkillSession(s: Session) {
  return s.kind === 'chat' && !s.archived && !s.isChild && !s.managed && !s.taskId &&
    !s.delegationRoot && !s.detachedAssignment && !s.privateAssignmentHistory &&
    !s.projectDiagnosis && !s.takeover && (!s.workMode || s.workMode === 'normal') &&
    (s.agentMode === 'ptc' || s.agentMode === 'standard');
}

function nonempty(text: unknown, max: number) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= max && !text.includes('\0');
}

export function validateRecipe(recipe: SkillRecipe) {
  if (!recipe || !isSkillName(recipe.name)) throw Error('名称请用小写字母、数字和单个连字符，最多 64 个字符。');
  if (!nonempty(recipe.description, 1024) || !nonempty(recipe.instructions, MAX_SKILL_BYTES) ||
      new TextEncoder().encode(recipe.instructions).length > MAX_SKILL_BYTES || !nonempty(recipe.sample, 4096))
    throw Error('请填写用途、规则和试跑样例。规则最多 16 KiB，样例最多 4096 字符。');
  if (recipe.expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(recipe.expectedHash))
    throw Error('技能版本无效。');
}

export const previewNames = ['preview_skill', 'preview_tool', 'suggest_skill'] as const;

export function readWorkPreview(message: Message): WorkPreview | undefined {
  if (message.role !== 'tool' || message.error || message.running || message.truncated || message.priorWorkspace ||
      !previewNames.some(name => message.tool === name) || message.text.length > 400000) return;
  try {
    const data = JSON.parse(message.text) as WorkPreview;
    if (data.kind === 'skill' && message.tool === 'preview_skill') {
      validateRecipe(data.recipe);
      return data;
    }
    if (data.kind === 'tool' && message.tool === 'preview_tool' &&
        nonempty(data.tool?.id, 64) && nonempty(data.tool?.name, 80) && nonempty(data.tool?.description, 1000) &&
        nonempty(data.tool?.code, 32768) && Array.isArray(data.tool.tests)) return data;
    if (data.kind === 'suggestion' && message.tool === 'suggest_skill' && nonempty(data.reason, 180)) return data;
  } catch {
    // A missing or truncated receipt is not a draft.
  }
}

// Use only three consecutive completed turns in this branch. Do not read other chats or attachments.
export function repeatedWork(messages: Message[]): string | undefined {
  const turns: string[] = [];
  let finished = false;
  for (let i = messages.length - 1; i >= 0 && turns.length < 3; i--) {
    const m = messages[i];
    if (m.priorWorkspace || m.error || m.running || m.backgroundStart || m.taskOrigin ||
        previewNames.some(name => name === m.tool)) return;
    if (m.finalAnswer && m.role === 'assistant') finished = true;
    if (m.role !== 'user') continue;
    if (!finished || m.text.length > 240 || /技能|skill|工具|自动化|别再|不用|不要/i.test(m.text)) return;
    const normalized = m.text.toLowerCase().replace(/\d+/g, '#').replace(/[\s\p{P}]/gu, '');
    if (normalized.length < 6) return;
    turns.push(normalized);
    finished = false;
  }
  if (turns.length === 3 && new Set(turns).size === 1) {
    const text = messages.findLast(m => m.role === 'user')!.text.trim();
    return '最近三次都在处理「' + text.slice(0, 32) + (text.length > 32 ? '…' : '') + '」这类任务，可以复用这些步骤。';
  }
}

export function workPreview(view: View, suggestions = true): WorkPreview | undefined {
  const { session, messages } = view;
  const result = messages.at(-1);
  if (!workSkillSession(session) || session.status !== 'idle' || session.quota || view.pending.length ||
      view.queue.length || view.unresolved?.length || view.delta || !result?.finalAnswer || result.role !== 'assistant' || result.priorWorkspace ||
      result.error || result.running || result.backgroundStart) return;
  const last = messages.findLastIndex(m => m.role === 'user');
  if (last < 0 || messages[last].priorWorkspace || messages[last].taskOrigin) return;
  // A model cannot convert its own suggestion into authorization in the same turn.
  const turn = messages.slice(last + 1);
  const suggestion = turn.findLast(m => m.role === 'tool' && m.tool === 'suggest_skill' && !m.error);
  if (suggestion) return suggestions ? readWorkPreview(suggestion) : undefined;
  const match = turn.findLast(m => previewNames.some(name => m.tool === name));
  if (match) return readWorkPreview(match);
  const reason = suggestions && repeatedWork(messages);
  if (reason) return { kind: 'suggestion', reason };
}
