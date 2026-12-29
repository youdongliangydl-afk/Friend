import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { capabilityJson } from './capability-runtime';
import type { PiHost } from './host';
import type { createPiSettings } from './settings';
import { sessionMode, thinkingProfile } from './session-thinking';
import { validateRecipe, type WorkDraft, type WorkSkillRequest, type WorkSkillResponse } from './work-skill';
import type { OpenAIConfig } from './model-config';

type Resources = Pick<ReturnType<typeof createPiSettings>, 'skillDetail' | 'checkRecipe' | 'saveRecipe'>;
type Ticket = { token: string; binding: string; draft: WorkDraft; until: number };

function runSample(path: string, config: OpenAIConfig, instructions: string, sample: string) {
  const worker = new Worker(path, { workerData: { skillTrial: { instructions, sample }, config } });
  return new Promise<string>((resolve, reject) => {
    const failed = () => reject(Error('试跑未得到完整结果，请检查模型连接或调整样例后重试。'));
    const timer = setTimeout(failed, 65000);
    worker.once('message', data => {
      clearTimeout(timer);
      if (typeof data?.text !== 'string' || !data.text.trim()) return failed();
      resolve(data.text);
    });
    worker.once('exit', () => { clearTimeout(timer); failed(); });
    worker.once('error', failed);
  }).finally(() => worker.terminate());
}

export class WorkSkillService {
  private trials = new Map<string, Ticket>();
  private running = new Set<string>();

  constructor(private host: PiHost, private resources: Resources, private check: (id: string) => void) {}

  private source(id: string, reply: string, kind: WorkDraft['kind']) {
    this.check(id);
    const s = this.host.workSkillSource(id, reply, kind);
    const binding = JSON.stringify([id, reply, s.workspace, s.piSessionId, s.agentMode, s.permission,
      s.model, s.profileId, s.thinkingChoice]);
    return { s, binding };
  }

  async handle(request: WorkSkillRequest): Promise<WorkSkillResponse> {
    if (request.op === 'detail')
      return { status: 'detail', instructions: this.resources.skillDetail(request.name, request.hash) };
    const { id, reply } = request;
    if (this.running.has(id) || this.running.size >= 4) throw Error('已有试跑或保存正在进行，请稍候。');
    this.running.add(id);
    try {
      if (request.op === 'trial') {
        this.trials.delete(id);
        const draft: WorkDraft = JSON.parse(capabilityJson(request.draft, 360000));
        if (draft?.kind !== 'skill' && draft?.kind !== 'tool') throw Error('请选择技能或工具。');
        const { s, binding } = this.source(id, reply, draft.kind);
        let output: string;
        if (draft.kind === 'skill') {
          validateRecipe(draft.recipe);
          this.resources.checkRecipe(draft.recipe);
          const profile = thinkingProfile(this.host.config.get().profiles, s);
          if (!profile || profile.locked || profile.unlocking) throw Error('请先重新连接会话模型。');
          const config = sessionMode(this.host.config.model(profile.id), s.thinkingChoice);
          if (config.model !== s.model) throw Error('模型已变化，请重新选择。');
          const { instructions, sample } = draft.recipe;
          output = await runSample(this.host.workerPath, config, instructions, sample);
        } else {
          const results = await this.host.capabilities.trial(draft.tool);
          output = results.map((result, i) => '用例 ' + (i + 1) + ' 通过 · ' + result).join('\n');
        }
        if (binding !== this.source(id, reply, draft.kind).binding) throw Error('会话已变化，请重新试跑。');
        const ticket = randomUUID();
        if (this.trials.size >= 32) this.trials.delete(this.trials.keys().next().value!);
        this.trials.set(id, { token: ticket, binding, draft, until: Date.now() + 30 * 60 * 1000 });
        return { status: 'trial', ticket, output };
      }
      const pending = this.trials.get(id);
      if (request.op !== 'save' || !pending || pending.token !== request.ticket || pending.until < Date.now())
        throw Error('请先试跑当前版本。');
      const { draft, binding } = pending;
      const guard = () => {
        if (binding !== this.source(id, reply, draft.kind).binding) throw Error('会话已变化，请重新试跑。');
      };
      guard();
      this.trials.delete(id);
      // The renderer cannot replace any field between a successful trial and the save.
      const saved = draft.kind === 'skill' ? this.resources.saveRecipe(draft.recipe) :
        await this.host.capabilities.define(draft.tool, undefined, guard);
      if (draft.kind === 'skill') await this.host.invalidate({});
      this.host.notify();
      return { status: 'saved', name: saved.name, enabled: saved.enabled };
    } finally {
      this.running.delete(id);
    }
  }
}
