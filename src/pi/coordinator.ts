import { RecoveryCoordinator } from './recovery-coordinator';
import { macTools, personalDesktopToolNames } from './doro-mac-tools';
import { jobNames, remoteJobTools } from './job-tools';
import { QuotaQueue } from './quota';
import { Manager } from './manager';
import { ChatSchedules } from './chat-schedule';
import { Collaboration } from './collaboration';
import type { DesktopActions } from './desktop-actions';
import type { PiHost } from './host';
import { PiSchedule } from './schedule';
import type { Action, Session, Snapshot } from './shared';
import { projectSkillResources } from './project-skills';
import { AssistantPlugins, resourceSignature, scopedResources } from './plugin-scope';
import type { PiResources } from './resources';

// One clock and one IPC policy for direct chats, delegated work and the manager.
export class Coordinator {
  readonly manager: Manager;
  readonly schedule: PiSchedule;
  readonly quota: QuotaQueue;
  readonly chats: ChatSchedules;
  readonly agents: Collaboration;
  private readonly plugins: AssistantPlugins;
  private timer?: NodeJS.Timeout;
  readonly recovery: RecoveryCoordinator;
  private starting?: Promise<void>;
  private closing = false;
  private previousAssistantEnabled: boolean;

  constructor(
    readonly host: PiHost,
    desktop: DesktopActions,
    now: () => number = Date.now,
    onEvent?: (session: import('./shared').Session, event: 'settled' | 'request') => void,
  ) {
    this.recovery = new RecoveryCoordinator(host.catalog, now, !!host.config.ready);
    this.schedule = new PiSchedule(
      host.catalog.db,
      now,
      (id) => id.startsWith('chat:') || this.assistantEnabled,
    );
    this.quota = new QuotaQueue(host, (s) => this.assertSessionEnabled(s), now, this.recovery);
    this.plugins = new AssistantPlugins(host.catalog.db);
    this.agents = new Collaboration(host, (id) => !!this.schedule.describe('chat:' + id)?.activeRun, this.recovery);
    this.manager = new Manager(host, this.schedule, this.agents, now, this.recovery);
    host.catalog.db
      .exec(`CREATE TRIGGER IF NOT EXISTS clear_task_capabilities AFTER DELETE ON assignments BEGIN
      DELETE FROM pi_task_capabilities WHERE task=OLD.id;
    END`);
    this.manager.setCapabilityEvidence((grant) => host.capabilities.evidence(grant));
    this.previousAssistantEnabled = this.assistantEnabled;
    this.chats = new ChatSchedules(host, this.schedule, this.recovery);
    host.perceptionDispatch = (owner,request,route,tickets) =>
      this.manager.perceptionDispatch(owner, request, route, tickets);
    host.draftOnly = s => this.manager.localDraft(s);
    host.desktopContext = (s,request) => this.manager.desktopContext(s,request);
    host.extension = {
      recoveryReady: () => this.recovery.allowed,
      matterExecutionAllowed: (s) => this.manager.matterExecutionAllowed(s),
      quotaToken: (id) => this.quota.token(id),
      armScheduled: (id, request) => this.recovery.arm(this.host.catalog.get(id), request),
      clockDispatch: (id, request) => {
        const s = this.host.catalog.get(id);
        if (!this.recovery.dispatch(s, request)) return false;
        this.assertSessionEnabled(s);
        if (s.archived) throw Error('会话已归档，请核对本次执行。');
        if (request) {
          const schedule = this.schedule.describe(s.taskId ?? 'chat:' + id);
          if (schedule?.activeRun?.id !== request || (schedule.paused && schedule.activeRun.kind !== 'manual'))
            throw Error('日程已变化，请核对本次执行。');
        }
        return true;
      },
      rearmReview: (id, request) => this.manager.rearmReview(id,request),
      reviewDispatch: (id,request) => this.manager.reviewDispatch(id,request),
      reviewUsageBinding: (s,id)=>this.manager.reviewUsageBinding(s,id),
      stopReview: (id) => this.manager.stopReview(id),
      shutdownDrained: () => this.recovery.drained(),
      inputConsumed: (s, requestId, entryId, text, mode) => this.manager.inputConsumed(s,requestId,entryId,text,mode),
      coordinationRejected: (s, requestId) => this.manager.coordinationRejected(s,requestId),
      personalFeedback: (s) => this.manager.personalFeedback(s),
      creationGrant: (s) => this.manager.creationGrant(s),
      teamTasks: (s) => this.agents.teamTasks(s),
      waitAdmission: (s, input) => this.agents.waits.admit(s, input),
      waitDispatch: (id, request, context, proof) => this.agents.waits.dispatch(id, request, context, proof),
      invalidateReports: (id) => {
        this.agents.waits.cancel(id, 'invalid');
        this.agents.reports.changed(id);
      },
      armChildReport: (s, request) => this.recovery.arm(s, request),
      childReportDispatch: (s, request, context) => {
        if (!this.recovery.dispatch(s, request) || !this.agents.reports.check(s, request, context))
          throw Error('原汇报的会话、权限或子结果已变化。');
      },
      childReportConsumed: (id, request, entry) => {
        this.agents.reports.receipts.reconcile(id, entry, request);
        this.agents.waits.received(id);
      },
      stopChildren: (id) => this.agents.stopChildren(id),
      tools: (s) => [
        ...(this.manager.coordinated(s) ? [] : desktop.tools(s)),
        ...(this.manager.coordinated(s) ? [] : this.agents.tools(s)),
        ...this.manager.tools(s),
        ...(!this.manager.coordinated(s) && this.allowDesktop(s) ? macTools.filter(
          tool => tool.name.startsWith('mac_') && !personalDesktopToolNames.has(tool.name)) : []),
        ...(s.kind === 'assistant' || this.agents.childIds().has(s.id) ? [] : remoteJobTools),
      ],
      system: (s) => this.manager.system(s),
      personalDelivery: (s, messages, userText) => this.manager.projectMacDelivery(s.id, messages, userText),
      call: (s, name, args, signal, revision, callId) => {
        this.assertSessionEnabled(s);
        if (!this.manager.matterExecutionAllowed(s)) throw Error('整个事项已暂停或取消。');
        if (this.manager.localDraft(s)) throw Error('本轮仅在主对话核对草稿。');
        if(this.manager.voiceRestricted(s)&&s.kind!=='assistant')throw Error('语音委托不允许转交或调用额外设备。');
        if((this.manager.voiceRestricted(s)||this.manager.voiceReadOnly(s))&&name.startsWith('browser_'))throw Error('语音委托不能操作浏览器。');
        if (name === 'delivery_progress') return Promise.resolve(this.manager.deliveryProgress(s, args, signal));
        if (this.manager.coordinated(s) && !jobNames.has(name))
          throw Error('此交付仅允许使用当前项目内的工具，不能转移授权或操作电脑。');
        if (s.kind === 'assistant') {
          if (name.startsWith('browser_')) {
            if (this.manager.id !== s.id || !this.host.currentRequestId(s.id))
              throw Error('请在个人助理主对话中操作浏览器。');
            return desktop.call(s, name, args, signal, revision, callId);
          }
          return this.manager.call(s, name, args, signal, revision, callId);
        }
        if (name.startsWith('mac_')) {
          const owner = this.manager.id;
          const request = host.currentRequestId(s.id);
          if (!owner || !request || personalDesktopToolNames.has(name) || !this.allowDesktop(s)) throw Error('本会话未获本机操作权限。');
          const valid = () =>
            !signal.aborted &&
            !this.closing &&
            this.manager.id === owner &&
            host.currentRequestId(s.id) === request &&
            this.allowDesktop(host.catalog.get(s.id));
          return this.manager.mac
            .call(owner, s.id + '|' + request, name, args, signal, valid, true)
            .then((result) => ({ macAction: name, result }));
        }
        if (jobNames.has(name)) return host.jobs.call(s.id, name, args, signal, revision, callId);
        if (name.startsWith('browser_')) return desktop.call(s, name, args, signal, revision, callId);
        return this.agents.call(s, name, args, signal, revision ?? 0, callId);
      },
      managed: (s, beforeStart) => this.manager.managed(s, beforeStart),
      toolAuthority: (s) => this.manager.toolAuthority(s),
      canPublishProject: (s,changed,paths,fromFile) => this.manager.canPublishProject(s,changed,paths,fromFile),
      coordinated: (s) => this.manager.coordinated(s),
      protectProject: (s) => s.kind !== 'assistant' && this.manager.managed(s) &&
        (s.temporary === false || !!this.manager.handoffPermissions(s)?.includes('execute')),
      // A scheduled run already has its own durable recovery and retry controls.
      quotaEligible: (s) =>
        this.manager.matterExecutionAllowed(s) && !this.agents.reports.running(s.id) &&
        !this.schedule.describe(s.taskId ?? 'chat:' + s.id)?.activeRun &&
        !this.agents.activeChildren(s.id).length,
      isDelegatedChild: (s) => this.agents.childIds().has(s.id),
      pluginResources: (s, resources) => this.pluginResources(s, resources),
      unattended: (s) =>
        this.manager.managed(s) || !!this.schedule.describe(s.taskId ?? 'chat:' + s.id)?.activeRun,
      handoffPermissions: s => this.manager.handoffPermissions(s),
      terminalBlocked: (s) => this.manager.terminalBlocked(s),
      hidePersonalCopies: (s,id) => this.manager.hidePersonalCopies(s,id),
      authorize: (s, r) => this.manager.authorize(s, r),
      questionRedirect: (s,question) => this.manager.questionRedirect(s,question),
      routeProjectQuestion: (s,question) => this.manager.routeProjectQuestion(s,question),
      event: (s, type, detail) => {
        if (type === 'settled') {
          const request = host.currentRequestId(s.id);
          if (request)
            this.manager.mac.releaseRequest(s.kind === 'assistant' ? request : s.id + '|' + request);
        }
        const reporting = this.agents.reports.running(s.id);
        this.agents.event(s, type, detail);
        this.chats.event(s, type, detail);
        this.manager.event(s, type, detail);
        if (onEvent && !reporting && !s.quota && (type === 'request' || type === 'settled')) {
          try {
            const current = s.goal && type === 'settled' ? host.describe(host.catalog.get(s.id)) : s;
            if (type === 'settled' && current.goal?.status === 'active') return;
            if (this.assistantEnabled || !this.isAssistantScoped(current)) onEvent(current, type);
          } catch {
            /* Optional session hooks must not affect task execution. */
          }
        }
      },
    };
  }
  private allowDesktop(s: Session): boolean {
    const owner = this.manager.id;
    if (!owner || !this.assistantEnabled || s.kind === 'assistant' || this.manager.voiceRestricted(s) ||
        !this.manager.mac.shared(owner))
      return false;
    let current = s;
    for (let depth = 0; depth <= 3; depth++) {
      if (
        current.archived ||
        current.takeover ||
        current.workMode === 'plan' ||
        current.workMode === 'goal' ||
        (current.agentMode && !['standard', 'ptc'].includes(current.agentMode)) ||
        this.schedule.describe(current.taskId ?? 'chat:' + current.id)?.activeRun ||
        this.manager.terminalBlocked(current)
      )
        return false;
      if (!this.agents.childIds().has(current.id)) {
        return (
          this.manager.managed(current) ||
          (current.kind === 'chat' && current.permission === 'allPermissions')
        );
      }
      if (!current.parentId || !this.host.catalog.sessions.has(current.parentId)) return false;
      current = this.host.catalog.get(current.parentId);
    }
    return false;
  }
  async setSessionRole(id: string, agentId: string | null) {
    if (this.closing) throw Error('应用正在退出');
    if (typeof id !== 'string' || !id) throw Error('会话标识无效');
    if (agentId !== null && (typeof agentId !== 'string' || !agentId)) throw Error('请选择角色');
    const s = this.host.catalog.get(id);
    this.assertSessionEnabled(s);
    if (
      s.kind !== 'chat' ||
      s.parentId ||
      s.taskId ||
      s.takeover ||
      s.isChild ||
      s.managed ||
      s.delegationRoot ||
      s.archived ||
      this.manager.managed(s)
    )
      throw Error('仅可为本人可编辑的普通会话更换主 Agent');
    if (this.agents.activeChildren(id).length)
      throw Error('请等待子任务结束后再更换主 Agent。');
    if (this.agents.reports.running(id))
      throw Error('子任务结果正在汇报，请稍后再更换主 Agent。');
    if (this.schedule.describe(s.taskId ?? 'chat:' + id)?.activeRun)
      throw Error('请等待定时任务结束后再更换主 Agent。');
    await this.host.setSessionRole(id, agentId);
  }
  async agentMode(action: Extract<Action, { type: 'agentMode' }>) {
    if (this.closing) throw Error('应用正在退出');
    if (action.op === 'switch' && action.id && this.agents.activeChildren(action.id).length)
      throw Error('请等待子任务结束后再切换模式。');
    return this.host.agentMode(action);
  }
  goal(action: Extract<Action, { type: 'sessionGoal' }>) {
    if (this.closing) throw Error('应用正在退出');
    this.agents.goals.control(action);
  }
  get assistantEnabled() {
    return this.manager.assistantEnabled;
  }
  assertAssistantEnabled() {
    this.manager.assertAssistantEnabled();
  }
  assertSessionEnabled(s: Session) {
    this.manager.assertSessionEnabled(s);
  }
  assertAssistantCanDisable() {
    if (this.assistantEnabled) this.manager.assertAssistantCanDisable();
  }
  assistantPreferenceChanged() {
    const enabled = this.assistantEnabled;
    if (enabled === this.previousAssistantEnabled) return;
    if (enabled) this.schedule.skipElapsed((id) => !id.startsWith('chat:'));
    this.manager.assistantPreferenceChanged();
    this.previousAssistantEnabled = enabled;
  }
  private isAssistantScoped(s: Session) {
    if (s.kind === 'assistant' || s.taskId) return true;
    // parentId alone also identifies ordinary forks.
    if (!s.parentId) return false;
    const children = this.agents.childIds();
    let node: Session | undefined = s;
    for (let depth = 0; depth < 3 && node?.parentId && children.has(node.id); depth++) {
      node = this.host.catalog.sessions.get(node.parentId);
      if (node?.taskId) return true;
    }
    return false;
  }
  private pluginResources(s: Session, resources: PiResources): PiResources {
    const owner = this.manager.id;
    const scope =
      s.kind === 'assistant' ? 'assistant' : this.manager.managed(s, true) ? 'managed' : 'ordinary';
    const policy =
      owner && (scope === 'managed' || s.id === owner) ? this.plugins.policy(owner, resources) : undefined;
    if (scope === 'ordinary') return projectSkillResources(this.host.catalog.db, s, resources);
    return scopedResources(resources, scope, policy);
  }
  private async releasePluginWorkers(ids: string[]) {
    if (ids.some((id) => this.host.pluginBusy(id))) {
      throw Error('请等待助理、相关托管会话和子任务空闲，或停止当前运行后再更改插件范围。');
    }
    await Promise.all(ids.map((id) => this.host.release(id)));
  }
  async setAssistantPlugin(action: Extract<Action, { type: 'assistantPlugin' }>) {
    this.assertAssistantEnabled();
    const owner = this.manager.id;
    if (!owner || action.id !== owner || this.closing) throw Error('助理已变化，请重新打开设置。');
    const affected = this.host.catalog.list().filter((s) => this.manager.managed(s, true));
    if (affected.some((s) => this.host.pluginBusy(s.id))) {
      throw Error('助理或托管任务仍在运行，请等待或停止后再修改插件设置。');
    }
    const resources = this.host.config.resources?.() ?? {};
    this.plugins.set(owner, action, resources);
    // The stored policy changes synchronously before any new worker may open.
    for (const s of affected) this.host.changed(s.id);
    await Promise.all(affected.map((s) => this.host.release(s.id)));
    this.manager.kick();
  }
  pruneAssistantPlugins() {
    const owner = this.manager.id;
    if (owner) this.plugins.prune(owner, this.host.config.resources?.() ?? {});
  }
  private changesTaskPlugins() {
    const resources = this.host.config.resources?.() ?? {};
    const owner = this.manager.id;
    const managed = scopedResources(
      resources,
      'managed',
      owner ? this.plugins.policy(owner, resources) : undefined,
    );
    return resourceSignature(resources) !== resourceSignature(managed);
  }
  async adopt(id: string, goal: string, permissions?: import('./adoption').HandoffPermission[]) {
    this.assertAssistantEnabled();
    // A previously selected advisor is scoped to the user's ordinary session.
    // Never reuse this worker for an assistant delegation, even with identical plugins.
    if (
      this.changesTaskPlugins() ||
      this.host.catalog.get(id).advisorProfileId ||
      this.host.catalog.get(id).agentMode === 'ptc'
    )
      await this.releasePluginWorkers([id]);
    return this.manager.adopt(id, goal, permissions);
  }
  async reset(owner: string) {
    const id = await this.manager.reset(owner);
    this.plugins.retain(id);
    return id;
  }
  async control(action: Extract<Action, { type: 'task' }>, assertCurrent?: () => void) {
    this.assertAssistantEnabled();
    if (action.op === 'takeover' && this.manager.list().some(t => t.id === action.taskId && t.handoff)) {
      // Revoke immediately. The handoff worker stays restricted until release
      // and PiHost.open will replace it before allowing an ordinary turn.
      assertCurrent?.();
      this.manager.control(action);
      this.host.refreshPersonalApprovals();
      return;
    }
    if ((action.op === 'return' || action.op === 'takeover') && this.changesTaskPlugins()) {
      const task = this.manager.list().find((item) => item.id === action.taskId);
      if (task && task.takeover !== (action.op === 'takeover')) {
        const ids = [task.sessionId, ...this.agents.activeChildren(task.sessionId)];
        await this.releasePluginWorkers(ids);
        // A schedule or another desktop action may have changed the state while the old workers closed.
        if (ids.some((id) => this.host.pluginBusy(id)) || this.agents.activeChildren(task.sessionId).length) {
          throw Error('托管任务状态已变化，请等待当前运行结束后重试。');
        }
      }
    }
    if (action.op === 'cancel' && this.changesTaskPlugins()) {
      const task = this.manager.list().find((item) => item.id === action.taskId);
      if (task && !task.takeover && !this.host.pluginBusy(task.sessionId)) {
        await this.host.release(task.sessionId);
      }
    }
    assertCurrent?.();
    this.manager.control(action);
  }
  private freefallActivity(owner:string) {
    if (this.manager.mac?.activity) return this.manager.mac.activity(owner);
    const control=this.manager.mac?.freefall;
    if (control && 'activity' in control && typeof control.activity==='function') return control.activity(owner);
    return control?.view(owner);
  }
  snapshot(): Snapshot {
    const children = this.agents.childIds();
    const owner = this.manager.id;
    const resources = this.host.config.resources?.() ?? {};
    const policy = owner ? this.plugins.policy(owner, resources) : undefined;
    const assistantSkills =
      scopedResources(resources, 'assistant', policy).skills?.map((skill) => skill.name) ?? [];
    const managedSkills =
      scopedResources(resources, 'managed', policy).skills?.map((skill) => skill.name) ?? [];
    return {
      capabilities: this.host.capabilities.list(),
      modes: this.host.catalog.modes.list().filter(mode => mode.id !== 'create'),
      defaultAgentMode: this.host.catalog.modes.defaultId,
      sessions: this.host.catalog.list().map((s) => {
        const session = this.host.describe(s);
        if (children.has(s.id)) session.isChild = true;
        if (s.parentId && s.takeover && this.manager.reclaimedFork(s)) session.reclaimedFork = true;
        if (s.id === owner) session.assistantPluginPolicy = policy;
        if (s.kind === 'assistant') session.availableSkills = s.id === owner ? assistantSkills : [];
        else if (this.manager.managed(s, true)) session.availableSkills = managedSkills;
        return session;
      }),
      settings: this.host.config.get(),
      tasks: this.manager.list(),
      matters: this.manager.listMatters(),
      ...(owner && this.assistantEnabled && this.manager.continuityViews?.(owner)),
      ...(owner && this.assistantEnabled && this.manager.mac?.paused?.(owner) && { computerPaused: true as const }),
      ...(owner && this.assistantEnabled && {
        freefallActivity: this.freefallActivity(owner),
        freefallSession: this.manager.mac?.freefall?.session?.(owner),
      }),
      assistantId: this.manager.id,
      doroBrief: owner && this.assistantEnabled ? this.manager.briefs.store.view(owner) : undefined,
      chatSchedules: this.chats.list(),
    };
  }
  companionTick?: (owner:string, recovery?:'startup'|'resume') => void;
  tick(recovery?: 'startup' | 'resume') {
    this.recovery.run(recovery, cause => this.advance(cause));
  }
  private advance(recovery?: 'startup' | 'resume') {
    if (this.closing) return;
    if (recovery) {
      if (this.host.catalog.reconcileOnBoot) this.host.reconcileToolEffects();
      this.agents.reports.resumePending();
      this.manager.recoverReviews();
    }
    this.agents.waits.advance(recovery);
    this.quota.tick(recovery === 'startup');
    const events = this.schedule.tick({
      recovery,
      busy: (id) => (id.startsWith('chat:') ? this.chats.busy(id) : this.manager.busy(id)),
    });
    for (const m of events.missed) {
      if (m.taskId.startsWith('chat:')) this.chats.miss(m);
      else this.manager.miss(m);
    }
    for (const run of events.runs) {
      if (run.taskId.startsWith('chat:')) this.chats.due(run);
      else this.manager.due(run);
    }
    if (recovery) this.manager.kick();
    this.manager.reconcileDeliveries();
    if (this.manager.id && this.assistantEnabled) {
      // Legacy subscriptions cannot silently take over the new proactive grant.
      this.manager.tickContinuity?.(this.manager.id);
      this.companionTick?.(this.manager.id,recovery);
    }
  }
  suspend = () => {
    this.recovery.suspend();
  };
  resume = () => {
    if (this.recovery.resume()) {
      this.tick('resume');
      this.recovery.refreshDecisions((id) => this.host.changed(id));
    }
  };
  start(beforeTimers?: () => Promise<void>) {
    return this.starting ??= this.initialize(beforeTimers);
  }
  private async initialize(beforeTimers?: () => Promise<void>) {
    if (this.closing) return;
    this.recovery.begin();
    await this.manager.recoverReset();
    if (this.closing) return;
    this.plugins.retain(this.manager.id);
    this.quota.prepareStartup();
    if (beforeTimers) await beforeTimers();
    await this.host.config.ready;
    if (this.closing) return;
    this.recovery.prepared();
    this.tick('startup');
    this.recovery.refreshDecisions((id) => this.host.changed(id));
    this.timer = setInterval(() => this.tick(), 5000);
    this.timer.unref();
  }
  close() {
    if (this.closing) return;
    this.closing = true;
    this.recovery.close();
    clearInterval(this.timer);
    this.manager.close();
    this.agents.close();
  }
}
