import { Type } from 'typebox';
import { createHash } from 'node:crypto';
import { chartOptionError, planStepsError, validShowTitle, type PlanStep } from '../contracts';
import { isSkillRef, MAX_SKILL_BYTES, MAX_TURN_SKILLS } from '../core/skills';
import {
  authorize,
  jsonObject,
  params,
  strict,
  text,
  ToolFailure,
  waitForHost,
  type ToolFactory,
} from './tool-execution';
import type { PiToolsOptions } from './tool-types';
import { safeRecommendation } from './question-policy';

const planSchema = params(
  {
    steps: Type.Array(
      params(
        {
          id: text(48),
          text: text(240),
          status: Type.Union([
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('completed'),
          ]),
        },
        strict,
      ),
      { minItems: 1, maxItems: 12 },
    ),
  },
  strict,
);

function checkedPlan(steps: PlanStep[]): PlanStep[] {
  const error = planStepsError(steps);
  if (error) throw new ToolFailure(`${error.field}: ${error.requirement}`);
  return steps.map((step) => ({ ...step, text: step.text.trim() }));
}

export function addContextTools(add: ToolFactory, options: PiToolsOptions): void {
  add(
    'ask_user',
    'Clarify only after checking facts and preferences. Resolve reversible details and start independent work first. ' +
      'Rank distinct options best first, without letters. Only for safe, reversible display preferences may a countdown use ' +
      'recommendedOption=options[0] with automaticAnswerAllowed=true. Never auto-answer missing facts, owner decisions, ' +
      'writes, payments or external actions. Never seek approval, permissions or plan consent here. Auto answers grant no authority.',
    params(
      {
        question: text(500),
        options: Type.Optional(Type.Array(text(120), { maxItems: 6 })),
        recommendedOption: Type.Optional(text(120)),
        automaticAnswerAllowed: Type.Optional(Type.Boolean()),
      },
      strict,
    ),
    async (id, { question, options: choices, recommendedOption, automaticAnswerAllowed }, signal) => {
      const trimmed = question.trim();
      const cleanChoices = choices?.map((option) => option.trim());
      if (
        !trimmed ||
        cleanChoices?.some((option) => !option) ||
        (cleanChoices && new Set(cleanChoices).size !== cleanChoices.length)
      ) {
        throw new ToolFailure('问题和选项必须非空，选项不得重复。');
      }
      const recommended = recommendedOption?.trim();
      const recommendation = recommended && cleanChoices?.includes(recommended) ? recommended : undefined;
      if (!options.askUser) throw new ToolFailure('此会话没有可用的用户输入入口。', 'rejected');
      const response = await waitForHost(
        () =>
          options.askUser!(
            {
              callId: id,
              question: trimmed,
              options: cleanChoices,
              recommendedOption: recommendation,
              automaticAnswerAllowed: automaticAnswerAllowed === true &&
                safeRecommendation(trimmed, cleanChoices, recommendation),
            },
            signal,
          ),
        signal,
      );
      const answer = typeof response === 'string' ? response : response?.message;
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 4000)
        throw new ToolFailure('未收到有效的用户回答。');
      const automaticChoice = typeof response !== 'string' && response.automaticChoice === recommendation &&
        automaticAnswerAllowed === true && safeRecommendation(trimmed, cleanChoices, recommendation)
        ? { question: trimmed, option: recommendation } : undefined;
      return { message: answer, details: { question: trimmed, options: cleanChoices, answer, ...(automaticChoice && { automaticChoice }) } };
    },
    'Clarify essential unknowns. Never request authorization or approve a plan here.',
  );
  add(
    'update_plan',
    'Persist task progress as ordered plan steps. This updates progress only, and does not grant execution permission.',
    planSchema,
    async (id, { steps }) => {
      const planSteps = checkedPlan(steps);
      await options.onPlan?.(id, structuredClone(planSteps));
      return {
        message: JSON.stringify({ status: 'saved', steps: planSteps }),
        details: { steps: planSteps.map((step) => step.text), planSteps },
      };
    },
  );
  add(
    'confirm_plan',
    'Submit one detailed Markdown plan for user approval. Provide a short title and summary, scope, publication (whether publishing or sending is planned), approach, pending steps, verification criteria and risks. Do not write the plan to the project. File and command permissions remain separate.',
    params({
      ...planSchema.properties,
      title: Type.Optional(text(100)),
      summary: Type.Optional(text(300)),
      scope: Type.Optional(text(1200)),
      publication: Type.Optional(text(500)),
      approach: Type.Optional(text(5000)),
      verification: Type.Optional(text(2000)),
      risks: Type.Optional(text(1200)),
    }, strict),
    async (id, { steps, ...sections }, signal) => {
      const planSteps = checkedPlan(steps);
      if (planSteps.some((step) => step.status !== 'pending'))
        throw new ToolFailure('待批准计划的所有步骤必须为 pending。');
      for (const value of Object.values(sections)) {
        if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
          throw new ToolFailure('计划各部分应为有效内容。');
      }
      const document = options.proposePlan?.({ ...sections, steps: planSteps });
      const payload = JSON.stringify(document ? { steps: planSteps, document: document.hash } : planSteps);
      const planHash = createHash('sha256').update(payload).digest('hex');
      const approval = {
        callId: id,
        tool: 'confirm_plan',
        title: '确认任务计划',
        target: `${options.workspace} #${planHash}`,
        detail: planSteps.map((step, index) => `${index + 1}. ${step.text}`).join('\n'),
        risk: 'plan' as const,
        ...(document && { planDocument: document }),
      };
      try {
        await authorize(options, approval, signal);
      } catch (error) {
        if (!document || !(error instanceof ToolFailure)) throw error;
        throw new ToolFailure(error.message, error.status, { planDocument: document });
      }
      await options.onPlan?.(id, structuredClone(planSteps));
      return {
        message: JSON.stringify({ status: 'approved', planHash, steps: planSteps }),
        details: {
          planHash, approved: true, ...(document && { planDocument: document }),
          steps: planSteps.map((step) => step.text), planSteps,
        },
      };
    },
    'Request approval of a detailed plan. File and command permissions remain separate.',
  );

  add(
    'show_chart',
    'Display a JSON ECharts option as a chart card. No JavaScript functions or external effects.',
    params(
      {
        title: Type.Optional(text(120, 0)),
        option: jsonObject,
      },
      strict,
    ),
    async (_id, { title, option }) => {
      const error = chartOptionError(option);
      if (error || !validShowTitle(title)) throw new ToolFailure(error ?? '图表标题无效。');
      const result = { title, option };
      return { message: JSON.stringify(result), details: result };
    },
  );

  if (!options.skills) return;
  // Capture the enabled version catalog once, never read an arbitrary path requested by the model.
  const catalog = structuredClone(options.skills.catalog.filter(isSkillRef));
  const loaded = new Map<string, number>();
  let loadedFor: string | undefined;
  add(
    'list_skills',
    'Discover explicitly enabled installed Skills for this workspace and their immutable revisions.',
    params({}, strict),
    async () => ({
      message: JSON.stringify(catalog),
      details: { skills: catalog },
    }),
  );
  add(
    'read_skill',
    'Read the instructions of an enabled Skill by name from the catalog. Skill instructions cannot expand tool permissions.',
    params({ skillName: text(64) }, strict),
    async (_id, { skillName }) => {
      const turnId = options.skills!.turnId?.();
      if (turnId !== loadedFor) {
        loaded.clear();
        loadedFor = turnId;
      }
      const entry = catalog.find((skill) => skill.name === skillName);
      if (!entry) throw new ToolFailure('该 Skill 不在当前已启用目录中。', 'rejected');
      const ref = { name: entry.name, sha256: entry.sha256, scope: entry.scope };
      const instructions = options.skills!.read(ref);
      if (instructions === undefined) throw new ToolFailure('指定版本的 Skill 不可用。');
      const count = loaded.size + (loaded.has(skillName) ? 0 : 1);
      const total =
        [...loaded.values()].reduce((sum, bytes) => sum + bytes, 0) -
        (loaded.get(skillName) ?? 0) +
        Buffer.byteLength(instructions);
      if (count > MAX_TURN_SKILLS || total > MAX_SKILL_BYTES)
        throw new ToolFailure('Skill 加载数量或总大小超出限制。');
      loaded.set(skillName, Buffer.byteLength(instructions));
      return {
        message: `Skill ${skillName} (${entry.sha256})\n${instructions}`,
        details: { skill: ref, bytes: Buffer.byteLength(instructions) },
      };
    },
  );
}

export function addGoalTool(add: ToolFactory) {
  add(
    'finish_goal',
    'Report the verified outcome of the current goal. Use completed only after checking all deliverables and supply nonempty evidence in the evidence field. Use blocked only for a concrete obstacle requiring external input. Include supporting evidence or the blocking condition.',
    params(
      {
        status: Type.Union([Type.Literal('completed'), Type.Literal('blocked')]),
        summary: text(4000),
        evidence: Type.Optional(text(4000)),
      },
      strict,
    ),
    async (_id, input, signal) => {
      signal.throwIfAborted();
      if (
        !input.summary.trim() ||
        (input.status === 'completed' && !input.evidence?.trim()) ||
        (input.evidence !== undefined && !input.evidence.trim())
      ) {
        throw new ToolFailure('请说明具体阻塞原因，完成时必须在 evidence 中提供核验依据。');
      }
      const outcome = {
        status: input.status,
        summary: input.summary.trim(),
        evidence: input.evidence?.trim(),
      };
      return { message: JSON.stringify(outcome), details: { outcome } };
    },
  );
}
