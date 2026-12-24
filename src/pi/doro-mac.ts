import { DoroFolder } from './doro-folder';
import { DoroTriggers, type TriggerHost } from './doro-triggers';
import { ChatSignals, chatSources } from './doro-chat-signals';
import type { WatchSource } from './doro-mac-types';
import { MacReceipts } from './mac-receipts';
import { validatePointer } from './computer-input';
import type { DatabaseSync } from 'node:sqlite';
import { crossRead } from './mac-cross-read';
import { nativeWindow } from './doro-native';
import { runMacApp, type MacAppAction } from './mac-apps';
import { checkMacAction, defaultMacPolicy, patchMacPolicy } from './doro-mac-policy';
import type { MacState, MacSettingAction } from './doro-mac-types';
import { CalendarWatch } from './doro-watch';
import type { DoroCalendar } from './doro-calendar';
import type { DoroBriefService } from './doro-brief';

const appIds = {
  TextEdit: 'com.apple.TextEdit',
  Calculator: 'com.apple.calculator',
  Preview: 'com.apple.Preview',
};
const labels: Record<string, string> = {
  mail_list: '查看邮件摘要',
  mail_draft: '打开邮件草稿',
  calendar_list: '查看系统日历',
  mac_cross_read: '跨应用核对窗口',
  mac_inspect: '查看目标窗口',
  mac_apps: '查找本机应用',
  mac_focus: '选择目标应用',
  mac_input: '操作目标窗口',
  mac_screenshot: '查看窗口截图',
  mac_insert: '追加并核对文字',
  mac_press: '操作当前窗口',
};
type Stored = Pick<MacState, 'sharedDesktop' | 'policy' | 'paused' | 'lastAction'>;
type Control = {
  request: string;
  at: number;
  pid: unknown;
  window: unknown;
  targetId?: string;
  bounds?: { width: number; height: number };
  elements: { id: string; canPress?: boolean; canSet?: boolean }[];
};
export class DoroMac {
  private busy?: AbortController;
  private target?: Control;
  // A selected process survives re-inspection, never an owner/request change.
  // An unresolved selection cannot silently redirect inspection to the user's app.
  private selection?: { owner: string; request: string; bundleId: string; pid?: number };
  private windows = new Set<string>();
  private pollAt = 0;
  private polling?: Promise<void>;
  private pendingArrival?: { owner: string; arrival: { count: number; types: string[] } };
  private revision = 0;
  readonly folder: DoroFolder;
  private lease?: { request: string; valid: () => boolean; at: number };
  private readonly writes: MacReceipts;
  private watch: CalendarWatch;
  private chats: ChatSignals;
  readonly triggers?: DoroTriggers;
  private pendingCalendar?: string;
  constructor(
    private db: DatabaseSync,
    private calendar: DoroCalendar,
    private briefs: DoroBriefService,
    private allowed: (owner: string) => boolean,
    private now: () => number = Date.now,
    private ax = nativeWindow,
    private application = runMacApp,
    triggerHost?: TriggerHost,
  ) {
    if (triggerHost) this.triggers = new DoroTriggers(db, triggerHost);
    this.db.exec('CREATE TABLE IF NOT EXISTS doro_mac(owner TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT');
    this.watch = new CalendarWatch(db);
    this.chats = new ChatSignals(db);
    this.folder = new DoroFolder(db);
    this.writes = new MacReceipts(db);
  }
  private get(owner: string): Stored {
    const saved = this.db.prepare('SELECT data FROM doro_mac WHERE owner=?').get(owner);
    if (saved) {
      try {
        const state = JSON.parse(String(saved.data));
        if (typeof state.paused === 'boolean')
          return {
            policy: patchMacPolicy(defaultMacPolicy(), state.policy),
            sharedDesktop: state.sharedDesktop === true,
            paused: state.paused,
            lastAction: state.lastAction,
          };
      } catch {
        /* invalid stored preferences fall back to no access */
      }
    }
    return { policy: defaultMacPolicy(), paused: false };
  }
  private put(owner: string, state: Stored) {
    this.db
      .prepare('INSERT OR REPLACE INTO doro_mac(owner,data) VALUES(?,?)')
      .run(owner, JSON.stringify(state));
  }
  paused(owner:string) { return !this.allowed(owner) || this.get(owner).paused; }
  canReadChat(owner:string) { return !this.paused(owner) && this.get(owner).policy.control !== 'off' && !this.busy; }
  shared(owner: string) {
    if (!this.allowed(owner)) return false;
    const s = this.get(owner);
    return !!s.sharedDesktop && !s.paused && s.policy.control === 'interact';
  }
  releaseRequest(request: string) {
    if (this.lease?.request === request) this.lease = undefined;
    if (this.target?.request === request) this.target = undefined;
    if (this.selection?.request === request) {
      this.selection = undefined;
      this.windows.clear();
    }
  }
  cancel() {
    this.lease = undefined;
    this.pendingArrival = undefined;
    this.pendingCalendar = undefined;
    this.revision++;
    this.busy?.abort();
    this.selection = undefined;
    this.windows.clear();
    this.target = undefined;
  }
  clearSource(owner: string) {
    this.triggers?.clear(owner, 'calendar');
    this.pendingCalendar = undefined;
    const state = this.get(owner);
    if (state.policy.watchCalendar) {
      this.put(owner, { ...state, policy: { ...state.policy, watchCalendar: false } });
      this.cancelWatchBrief();
    }
    this.resetBaseline(owner);
  }
  private resetBaseline(owner: string) {
    this.watch.clear(owner);
    this.pollAt = 0;
    this.revision++;
  }
  reset(owner: string) {
    this.cancel();
    this.clearSource(owner);
    this.writes.clear(owner);
    this.clearChats(owner);
    this.triggers?.clear(owner, 'folder');
    this.folder.disconnect(owner);
    this.db.prepare('DELETE FROM doro_mac WHERE owner=?').run(owner);
  }
  private clearChats(owner: string) {
    for (const source of chatSources) {
      this.chats.configure(owner,source,false);
      this.triggers?.clear(owner,source);
    }
  }
  chatSignals(owner: string) {
    return { feishu: this.chats.view(owner,'feishu'), wechat: this.chats.view(owner,'wechat') };
  }
  private sourceId(owner: string, source: WatchSource) {
    if (source === 'feishu' || source === 'wechat') return this.chats.grant(owner, source);
    if (source === 'folder') return this.folder.grant(owner);
    if (source === 'calendar' && this.get(owner).policy.watchCalendar) return this.calendar.grant(owner);
  }
  private triggerViews(owner: string) {
    if (!this.triggers) return undefined;
    const result: NonNullable<MacState['triggers']> = {};
    for (const source of ['folder', 'calendar', ...chatSources] as const) {
      const grant = this.sourceId(owner, source);
      if (grant) result[source] = this.triggers.view(owner, source, grant);
    }
    return result;
  }
  async settings(a: MacSettingAction): Promise<MacState> {
    if (
      !a ||
      typeof a.ownerId !== 'string' ||
      !this.allowed(a.ownerId) ||
      ![
        'read',
        'access',
        'halt',
        'save',
        'screenAccess',
        'shareDesktop',
        'unshareDesktop',
        'disconnectFolder',
        'linkTask',
        'watchChat',
      ].includes(a.action)
    )
      throw Error('请重新打开 Doro助理设置。');
    const owner = a.ownerId;
    const state = this.get(owner);
    const revision = this.revision;
    if (a.action === 'shareDesktop' || a.action === 'unshareDesktop') {
      if (a.action === 'shareDesktop' && (state.paused || state.policy.control !== 'interact'))
        throw Error('请先开启本机操作。');
      this.cancel();
      this.put(owner, { ...state, sharedDesktop: a.action === 'shareDesktop' });
    } else if (a.action === 'linkTask') {
      if (!this.triggers || !a.link || (state.paused && a.link.taskId !== null))
        throw Error('请先恢复电脑操作，再设置联动。');
      // Revocation is immediate; enabling waits for the asynchronous status probe below.
      if (a.link.taskId === null) {
        this.triggers.bind(owner, a.link);
        this.revision++;
      }
    } else if (a.action === 'watchChat') {
      const chat = a.chat;
      if (!chat || !chatSources.includes(chat.source) || typeof chat.enabled !== 'boolean')
        throw Error('请选择飞书或微信。');
      if (chat.enabled && (state.policy.control === 'off' || state.paused))
        throw Error('请先开启本机读取并恢复电脑操作。');
      if (!chat.enabled) {
        this.revision++;
        this.chats.configure(owner,chat.source,false);
        this.triggers?.clear(owner,chat.source);
        this.cancelWatchBrief();
      }
    } else if (a.action === 'disconnectFolder') {
      this.cancel();
      this.triggers?.clear(owner, 'folder');
      this.folder.disconnect(owner);
      this.cancelWatchBrief();
    } else if (a.action === 'save' || a.action === 'halt') {
      const next = a.action === 'save' ? patchMacPolicy(state.policy, a.patch) : state.policy;
      if (next.watchCalendar && !state.policy.watchCalendar && !this.calendar.connected(owner))
        throw Error('请先在通用设置中连接 .ics 文件。');
      const changed = state.policy.watchCalendar !== next.watchCalendar;
      this.cancel();
      if (changed || a.action === 'halt') this.resetBaseline(owner);
      if (changed) this.triggers?.clear(owner, 'calendar');
      if (a.action === 'halt') {
        this.triggers?.discardPending(owner);
        this.chats.pause(owner);
      }
      if (state.policy.control !== 'off' && next.control === 'off') {
        this.clearChats(owner);
        this.cancelWatchBrief();
      }
      state.policy = next;
      if (next.control !== 'interact') state.sharedDesktop = false;
      state.paused = a.action === 'halt' || (state.paused && Object.keys(a.patch ?? {}).length > 0);
      this.put(owner, state);
      if (state.paused || changed) this.cancelWatchBrief();
      if (!state.paused && next.watchCalendar) this.tick(owner);
    }
    const status = await this.ax(
      a.action === 'screenAccess' ? 'screenAccess' : a.action === 'access' ? 'access' : 'status',
      {},
      AbortSignal.timeout(20000),
    );
    if (!this.allowed(owner)) throw Error('助理已切换。');
    if (a.action === 'watchChat' && a.chat?.enabled) {
      if (revision !== this.revision || status.accessibility !== true) throw Error('设置已变化或缺少辅助功能权限，请刷新后重试。');
      this.chats.configure(owner,a.chat.source,true);
      this.revision++;
      this.pollAt = 0;
      await this.tick(owner);
      if (!this.allowed(owner)) throw Error('助理已切换。');
    }
    if (a.action === 'linkTask' && a.link && a.link.taskId !== null) {
      if (revision !== this.revision || this.get(owner).paused) throw Error('设置已变化，请重新确认。');
      this.triggers!.bind(owner, a.link, this.sourceId(owner, a.link.source));
      this.revision++;
      this.pollAt = 0;
    }
    const folder = this.folder.state(owner);
    return {
      sharedDesktop: false,
      ...this.get(owner),
      folder: folder.folder,
      folderError: folder.error,
      lastArrival: folder.lastEvent,
      triggers: this.triggerViews(owner),
      chatSignals: this.chatSignals(owner),
      virtualPointer: status.virtualPointer === true,
      accessibility: status.accessibility === true,
      screenCapture: 'screenCapture' in status && status.screenCapture === true,
      watchConnected: this.calendar.connected(owner),
    };
  }
  private cancelWatchBrief() {
    this.briefs.cancelWatch();
  }
  tick(owner: string) {
    const now = this.now();
    if (this.polling) return this.polling;
    if (now < this.pollAt || !this.allowed(owner)) return;
    this.pollAt = now + 60_000;
    const state = this.get(owner);
    if (state.paused) return;
    const revision = this.revision;
    const calendar = state.policy.watchCalendar && this.calendar.connected(owner);
    const folder = this.folder.state(owner).folder;
    const sources = state.policy.control === 'off' ? [] : chatSources.filter(s => this.chats.grant(owner,s));
    if (!calendar && !folder && !sources.length) return;
    // The briefing and the task are independent consumers. A slow summary must never
    // block detection, and a rejected or invalidated read must never launch work.
    const valid = () => revision === this.revision && this.allowed(owner);
    this.polling = Promise.all([
      folder ? this.folder.poll(owner, now, () => this.triggers?.observe(owner, 'folder', now), valid) : undefined,
      calendar ? this.calendar.read(owner, now).catch(() => undefined) : undefined,
      sources.length && !this.busy
        ? this.ax('chatBadges', {sources}, AbortSignal.timeout(5000)).catch(() => undefined)
        : undefined,
    ])
      .then(([arrival, events, result]) => {
        if (!valid()) return;
        const badge = result?.badges as Record<string,unknown> | undefined;
        const fresh = sources.filter(s => this.chats.observe(owner,s,badge?.[s],now,
          () => this.triggers?.observe(owner,s,now)));
        if (arrival) {
          const prior = this.pendingArrival?.owner === owner ? this.pendingArrival.arrival : undefined;
          this.pendingArrival = { owner, arrival: prior ? {
            count: prior.count + arrival.count,
            types: [...new Set([...prior.types, ...arrival.types])].sort(),
          } : arrival };
        }
        if (events && this.watch.observe(owner, events, now, () => this.triggers?.observe(owner, 'calendar', now)))
          this.pendingCalendar = owner;
        if (this.triggers) {
          for (const source of ['folder', 'calendar', ...chatSources] as const) {
            if (source === 'folder' ? !folder || this.folder.state(owner).error :
                source === 'calendar' ? !events?.connected || events.warning : !fresh.includes(source)) continue;
            const grant = this.sourceId(owner, source);
            if (grant && valid()) this.triggers.drain(owner, source, grant, now);
          }
        }
        if (this.briefs.running || !valid()) return;
        const update = this.pendingArrival?.owner === owner ? this.pendingArrival.arrival : undefined;
        const signals = this.chats.claim(owner,fresh,now);
        if (this.pendingCalendar === owner || update || signals.length) {
          if (signals.length) this.briefs.start(owner,true,true,update,signals);
          else if (update) this.briefs.start(owner, true, true, update);
          else this.briefs.start(owner, true, true);
          this.pendingArrival = undefined;
          this.pendingCalendar = undefined;
        }
      })
      .catch(() => {})
      .finally(() => {
        this.polling = undefined;
      });
    return this.polling;
  }
  async call(
    owner: string,
    request: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    valid: () => boolean,
    delegated = false,
  ) {
    if (!request || !this.allowed(owner) || !valid())
      throw Error(delegated ? '当前会话没有有效的本机操作授权。' : '电脑操作只接受当前 Doro 主对话。');
    if (delegated && (!this.shared(owner) || !name.startsWith('mac_')))
      throw Error('本会话未获本机操作权限。');
    if (this.busy) throw Error('请等待上一项电脑操作完成。');
    const state = this.get(owner);
    const { app, bundleId, ...rest } = args;
    if (name === 'mac_inspect' && bundleId !== undefined) {
      if (app !== undefined) throw Error('请只指定一个目标应用。');
      checkMacAction(state.policy, state.paused, 'mac_focus', { bundleId });
    }
    if (
      app !== undefined &&
      (name !== 'mac_inspect' || typeof app !== 'string' || !Object.hasOwn(appIds, app))
    )
      throw Error('不支持此应用。');
    if (name === 'mac_input' && (state.paused || state.policy.control !== 'interact'))
      throw Error(state.paused ? '当前已暂停' : '操作不被允许');
    const checked =
      name === 'mac_input'
        ? args
        : checkMacAction(state.policy, state.paused, name, name === 'mac_inspect' ? rest : args);
    // Keep the inspect/action pair together across sessions, never queue a stale click.
    if (
      this.lease &&
      this.lease.request !== request &&
      this.now() - this.lease.at < 45000 &&
      this.lease.valid()
    )
      throw Error('另一会话正在核对目标窗口，请等待该步骤结束后再观察。');
    this.lease = undefined;
    const job = (this.busy = new AbortController());
    const actionSignal = AbortSignal.any([signal, job.signal]);
    const guard = () => {
      actionSignal.throwIfAborted();
      if (!valid() || !this.allowed(owner)) throw Error('已取消当前电脑操作。');
    };
    if (this.selection?.owner !== owner || this.selection.request !== request) this.selection = undefined;
    const select = async (bundleId: string, runningOnly = false) => {
      this.windows.clear();
      this.selection = { owner, request, bundleId };
      const info = await this.ax('focus', runningOnly ? { bundleId, runningOnly } : { bundleId }, actionSignal);
      guard();
      if (
        info.bundleId !== bundleId ||
        typeof info.pid !== 'number' ||
        !Number.isSafeInteger(info.pid) ||
        info.pid <= 0
      )
        throw Error('未能确定目标应用，请重新选择。');
      this.selection = { owner, request, bundleId, pid: info.pid };
      if (state.sharedDesktop) this.lease = { request, valid, at: this.now() };
      return info;
    };
    let pendingWrite = '';
    const previous = this.target;
    this.target = undefined;
    try {
      guard();
      let receipt: unknown;
      if (name === 'mac_apps' || name === 'mac_focus') {
        receipt =
          name === 'mac_apps'
            ? await this.ax('apps', checked, actionSignal)
            : await select(String(checked.bundleId));
      } else if (name === 'mac_input' || name === 'mac_screenshot') {
        if (
          !previous ||
          previous.request !== request ||
          this.now() - previous.at > 45000 ||
          this.now() < previous.at ||
          previous.pid !== checked.pid ||
          previous.window !== checked.window ||
          !previous.bounds
        )
          throw Error('目标窗口已变化或已过期，请重新查看当前窗口。');
        if (name === 'mac_screenshot') {
          const image = await this.ax('screenshot', checked, actionSignal).catch((error: unknown) => {
            guard();
            if (error instanceof Error && error.message === '窗口指纹不匹配') {
              // Invalidate all old window handles. Only a new observation may supply a new one.
              this.windows.clear();
              throw Error('窗口指纹不匹配，本次截图没有返回。仅用 mac_inspect 重新查看原应用，确认仍是目标文档后可用新标识重试一次截图。禁止重放点击或写入。');
            }
            throw error;
          });
          guard();
          if (typeof image.jpeg !== 'string' || !image.jpeg.startsWith('/9j/') || image.jpeg.length > 2000000)
            throw Error('未取得有效的窗口图像。');
          this.target = previous;
          this.lease = { request, valid, at: previous.at };
          receipt = image;
        } else {
          if (checked.action === 'type' && typeof checked.text === 'string' && /[\r\n]/.test(checked.text))
            throw Error('键盘输入只支持单行。向文本编辑追加含换行的内容请使用 mac_insert，先核对已有文稿。');
          const input = validatePointer(checked, previous.bounds);
          const applied = await this.ax('input', input, actionSignal);
          if (applied.ok !== true) throw Error('操作未确认，请先重新观察窗口。');
          receipt = {
            ok: true,
            route: applied.route,
            verified: false,
            next: '仅已投递，请重新观察窗口确认操作结果。',
          };
        }
      } else if (name === 'mac_cross_read') {
        this.windows.clear();
        this.selection = undefined;
        receipt = await crossRead(checked, this.ax, actionSignal, guard, state.policy.visual);
      } else if (name === 'mac_inspect') {
        const selected = app as keyof typeof appIds | undefined;
        if (typeof bundleId === 'string' && (this.selection?.bundleId !== bundleId || !this.selection.pid)) {
          if (checked.window !== undefined) throw Error('请先读取目标应用窗口列表。');
          await select(bundleId, true);
        }
        if (selected) {
          if (state.policy.control !== 'interact') throw Error('仅允许读取当前窗口，请先手动切换应用。');
          if (this.selection?.bundleId !== appIds[selected] || !this.selection.pid)
            await select(appIds[selected]);
        }
        const selection = this.selection;
        if (delegated && !selection) throw Error('共享桌面时必须先用 mac_focus 或 bundleId 指定目标应用。');
        if (selection && !selection.pid) throw Error('请重新选择目标应用。');
        if (checked.window !== undefined && (!selection || !this.windows.has(String(checked.window))))
          throw Error('请先读取目标应用窗口列表。');
        const snapshot = await this.ax(
          'inspect',
          selection ? { pid: selection.pid, bundleId: selection.bundleId, ...checked } : {},
          actionSignal,
        );
        guard();
        if (selection && (snapshot.bundleId !== selection.bundleId || snapshot.pid !== selection.pid))
          throw Error('目标窗口已变化，请重新选择应用。');
        if (
          !Array.isArray(snapshot.elements) ||
          typeof snapshot.window !== 'string' ||
          typeof snapshot.pid !== 'number'
        )
          throw Error('未能识别窗口。');
        if (checked.window && snapshot.window !== checked.window) throw Error('目标窗口不匹配。');
        this.windows.clear();
        if (selection && Array.isArray(snapshot.windows))
          for (const item of snapshot.windows)
            if (typeof item?.window === 'string') this.windows.add(item.window);
        this.target = {
          request,
          targetId: typeof snapshot.targetId === 'string' ? snapshot.targetId : undefined,
          at: this.now(),
          pid: snapshot.pid,
          window: snapshot.window,
          bounds: snapshot.bounds as Control['bounds'],
          elements: snapshot.elements.map(({ id, canPress, canSet }) => ({ id, canPress, canSet })),
        };
        if (state.sharedDesktop) this.lease = { request, valid, at: this.now() };
        receipt = snapshot;
      } else if (name === 'mac_press' || name === 'mac_insert') {
        const field = previous?.elements.find((e) => e.id === checked.element);
        if (
          !previous ||
          previous.request !== request ||
          this.now() - previous.at > 45_000 ||
          this.now() < previous.at ||
          previous.pid !== checked.pid ||
          previous.window !== checked.window ||
          !(name === 'mac_press' ? field?.canPress : field?.canSet)
        )
          throw Error('当前控件未核对、已变更或已过期，请重新查看目标窗口。');
        if (name === 'mac_insert')
          pendingWrite = this.writes.begin(owner, request, name, { ...checked, targetId: previous.targetId });
        const result = await this.ax(name === 'mac_press' ? 'press' : 'setText', checked, actionSignal);
        if (result.rejected === true && pendingWrite) {
          this.writes.finish(pendingWrite, 'rejected');
          pendingWrite = '';
          throw Error(typeof result.reason === 'string' ? result.reason : '未执行写入。');
        }
        if (result.ok !== true) throw Error('操作结果不明，请先核对，勿重复执行。');
        const status =
          result.saveStatus === 'saved'
            ? 'saved'
            : result.saveStatus === 'uncertain'
              ? 'uncertain'
              : 'observed';
        const receiptId = pendingWrite;
        if (receiptId) {
          this.writes.finish(receiptId, status);
          pendingWrite = '';
        }
        receipt = {
          ok: true,
          verified: name === 'mac_insert' && status !== 'uncertain',
          ...(receiptId && { receiptId, saveStatus: status, diskVerified: status === 'saved', windowVerified: result.windowVerified===true }),
          next: '请读取当前窗口核对结果，不要重复上一步。',
        };
      } else {
        if (name === 'mail_draft' && !checked.to) throw Error('缺少收件人。');
        if (name === 'mail_draft') pendingWrite = this.writes.begin(owner, request, name, checked);
        receipt = await this.application(name as MacAppAction, checked, actionSignal);
        if (pendingWrite) {
          this.writes.finish(pendingWrite, 'observed');
          pendingWrite = '';
        }
      }
      guard();
      this.put(owner, { ...state, lastAction: { at: this.now(), label: labels[name] } });
      return receipt;
    } finally {
      if (pendingWrite) {
        try {
          this.writes.finish(pendingWrite, 'uncertain');
        } catch {
          /* reset may have removed this owner */
        }
      }
      if (this.busy === job) this.busy = undefined;
    }
  }
}
