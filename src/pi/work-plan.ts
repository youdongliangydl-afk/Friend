import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { MAX_PLAN_STEPS, type PlanStep } from '../contracts';
import { safeReadTargetPath, type Message, type PlanDocument } from './shared';

export const planInstructions = [
  '当前处于计划模式。用户选择规划即要求先审计划，输入只需描述任务，不需要再次指定规划或确认。',
  '先只读了解现状。必要信息缺失时用 ask_user 澄清。信息足够时必须调用 confirm_plan，不能只在对话里列几句话，也不要用 update_plan 或 ask_user 替代确认。',
  'Friend 会保存独立的 Markdown 计划文档。每次都提供 title 和一句话 summary，以及 scope（目标、修改范围、不改的部分）、publication（是否涉及发布或外发，若涉及需说明对象与确认方式）、approach（现状依据、具体方案和实施细节）、steps（有顺序的待办，状态全为 pending）、verification（验收方法和通过条件）、risks（风险、回退或待核对项）。按任务实际填写，区分已知、建议和假设，勿编造检查结果。',
  '聊天只需摘要。计划保存在会话内，切勿自行把计划写进项目。收到调整要求时以最新范围重新提交完整计划。',
  '只有 confirm_plan 返回 approved 后才能按该版计划继续执行，文件、命令和外部操作仍按各自权限处理。拒绝或取消后保持只读，等待用户下一步要求。',
].join('\n');

export interface PlanProposal {
  title?: string;
  summary?: string;
  scope?: string;
  publication?: string;
  approach?: string;
  verification?: string;
  risks?: string;
  steps: PlanStep[];
}

function short(text: string, limit: number) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : flat.slice(0, limit - 1) + '…';
}

function digest(markdown: string) {
  return createHash('sha256').update(markdown).digest('hex');
}

/** One private Markdown file per proposal. The transcript carries the exact bytes
 * shown for approval so reopening a branch never resolves a mutable project path. */
export class WorkPlans {
  private request?: string;
  private submitted = false;
  private readonly reads = new Map<string, string>();

  constructor(private readonly dataDir: string, private readonly workspace: string) {}

  begin(request?: string) {
    this.request = request === undefined ? undefined : short(request, 1800);
    this.submitted = false;
    this.reads.clear();
  }

  observe(message: Message) {
    if (this.request === undefined || message.role !== 'tool' || message.tool !== 'read' ||
        message.running || message.error || message.outcome !== 'ok' || message.priorWorkspace ||
        !safeReadTargetPath(message.file) || !message.hash || !/^[0-9a-f]{64}$/.test(message.hash)) return;
    if (this.reads.size < 12 || this.reads.has(message.file))
      this.reads.set(message.file, (message.truncated ? '节选' : '读取') + ' · ' + message.hash.slice(0, 10));
  }

  propose(plan: PlanProposal): PlanDocument {
    const title = short(plan.title || this.request || '', 100) || '任务计划';
    const summary = short(plan.summary || plan.steps.map(step => step.text).join(' · '), 300);
    const steps = plan.steps.map((step, i) => (i + 1) + '. ' + step.text.replace(/\n/g, '\n   ')).join('\n');
    const content = [
      plan.summary && '## 计划摘要\n\n' + summary,
      plan.scope?.trim() && '## 目标与范围\n\n' + plan.scope.trim(),
      plan.publication?.trim() && '## 发布与外发\n\n' + plan.publication.trim(),
      plan.approach?.trim() && '## 实施方案\n\n' + plan.approach.trim(),
      '## 执行步骤\n\n' + steps,
      plan.verification?.trim() && '## 验收方法\n\n' + plan.verification.trim(),
      plan.risks?.trim() && '## 风险与应对\n\n' + plan.risks.trim(),
      '## 执行权限\n\n批准仅适用于这版计划。文件、命令和外部操作仍按会话权限处理。',
    ];
    this.submitted = true;
    return this.save(title, summary, content, plan.steps.length);
  }

  // A text-only reply is useful for review but must never become an approval request.
  draft(text: string): PlanDocument | undefined {
    if (this.request === undefined || this.submitted || !text.trim()) return;
    this.submitted = true;
    return this.save('规划草稿', short(text, 200), ['## 规划回复\n\n' + text.trim()], 0);
  }

  private save(title: string, summary: string, content: (string | undefined)[], stepCount: number) {
    const sources = [...this.reads].map(([name, version]) =>
      '- ' + short(name, 240) + '（' + version + '）');
    const markdown = [
      '# ' + title,
      this.request && '## 本轮要求\n\n> ' + this.request,
      sources.length && '## 本轮读取记录\n\n' + sources.join('\n'),
      ...content,
    ].filter(Boolean).join('\n\n') + '\n';
    const id = randomUUID();
    const doc = { id, title, summary, stepCount, markdown, hash: digest(markdown), stored: false };
    try {
      const folder = realpathSync.native(this.dataDir);
      const path = relative(realpathSync.native(this.workspace), folder);
      // A broad project selection can include the app's own session directory.
      // In that case keep just the private transcript snapshot, never add a project file.
      if (folder !== this.dataDir || !lstatSync(folder).isDirectory() ||
          (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))) return doc;
      writeFileSync(join(folder, 'plan-' + id + '.md'), markdown, { flag: 'wx', mode: 0o600 });
      doc.stored = true;
    } catch {
      // The transcript remains available for review even if the sidecar cannot be saved.
    }
    return doc;
  }
}

export function readPlanDocument(value: unknown, draft: boolean): PlanDocument | undefined {
  if (!value || typeof value !== 'object') return;
  const { id, title, summary, stepCount, markdown, hash, stored } = value as PlanDocument;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      typeof title !== 'string' || !title || title.length > 100 ||
      typeof summary !== 'string' || !summary || summary.length > 300 ||
      !Number.isInteger(stepCount) || (draft ? stepCount !== 0 : stepCount < 1 || stepCount > MAX_PLAN_STEPS) ||
      typeof markdown !== 'string' || !markdown.startsWith('# ' + title + '\n') || digest(markdown) !== hash) return;
  return { id, title, summary, stepCount, markdown, hash, stored: stored === true };
}
