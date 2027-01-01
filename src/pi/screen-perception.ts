import { matchesVoiceApp } from './freefall';
import type { VoiceDesktopPlan } from './freefall-voice';
import { randomUUID } from 'node:crypto';
import { checkMacAction, parsePerceptionTarget, type MacPolicy, type PerceptionTarget } from './doro-mac-policy';
import type { FreefallActivity } from './doro-mac-types';

export interface PerceptionModel {
  /** Host fingerprint, never displayed or persisted. */
  id: string;
  label: string;
  valid: () => boolean;
  images: boolean;
  /** Optional upper bound supplied by the Host, in window-relative points. */
  region?: PerceptionTarget['region'];
}

type Fields = Record<string, unknown>;
type Size = { width: number; height: number };
type Target = { pid: number; window: string; bundleId: string; bounds?: Size; app?: string; title?: string };
type Anchor = {
  modelId: string; expires: number; target: Target;
  request?: string; scope?: PerceptionTarget['scope']; region?: PerceptionTarget['region'];
};
type NativeAction = 'status' | 'freefallTarget' | 'inspect' | 'screenshot';
interface ReadOptions {
  owner: string;
  request: string;
  entryId: string;
  text: string;
  voice: boolean;
  voicePlan?: VoiceDesktopPlan;
  name: string;
  args: Fields;
  signal: AbortSignal;
  valid: () => boolean;
  policy: () => MacPolicy;
  model?: PerceptionModel;
  /** Matched against this utterance by DoroMac. Never take a model-supplied
   * process id as evidence that a window is in scope. */
  bundleId?: string;
  snapshot?: Target;
  native: (action: NativeAction, input: Fields, signal: AbortSignal) => Promise<Fields>;
  notifyPrivate?: () => void;
}

type Pending = {
  activity: FreefallActivity;
  decide?: (allowed: boolean) => void;
};
type Turn = {
  owner: string;
  entryId: string;
  request: string;
  modelId: string;
  started: number;
  controller: AbortController;
  timer: NodeJS.Timeout;
  direct: boolean;
  sensitive: boolean;
  reading?: boolean;
  target?: Target;
  anchor?: Anchor;
  asked?: boolean;
  pending?: Pending;
  tickets: Map<string, ReadOptions>;
};

const stopped = '本次屏幕感知已停止。不要重试，可请本人直接提供文字。';
const changed = '目标窗口或范围已变化。请本人重新核对，不要改看其他窗口。';
const unavailable = '当前模型未获准接收所需资料或去向已变化。请核对模型权限，或改用文字。';
const duration = 120_000;

export function isPerceptionIntent(input: string) {
  const text = input.replace(/^【语音转写】/u, '').normalize('NFKC').trim();
  // Only user-authored read requests. Mixed requests still need the regular
  // action planner and its separate foreground consent.
  if (!text || text.length > 8000 || /[\r\n]/u.test(text)) return false;
  const order = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  const refusal = /不要|不许|不用|不必|禁止|请勿|拒绝|停止|取消|暂停|不能|别(?:再|帮|看|读|截|去)|没让|并非|不想|先不|没说|没要求|无需|不需要|不允许|不是让/iu;
  const indirect = /假如|假设|如果|比如|例如|引用|转述|复述|(?:文章|用户|文档|网页|别人|有人|他|她)说|这句话|怎么(?:用|让|开|关)|如何|能不能|能否|设置|教程|说过|举例|解释|翻译|建议|[“「『]|^[>"'#]/iu;
  const action = /发送|付款(?!页|界面|窗口)|提交|删除|写入|追加|填写|输入|键入|点击|点按|点一下|按下|点(?=\d)|拖动|打开|启动|滚动|切换|操作电脑|控制电脑/iu;
  if (refusal.test(order) || indirect.test(order) || action.test(order) ||
      /\b(?:if|never|don't|do not|example|quote|open|click|press|drag|type|append|write|send|scroll)\b/iu.test(order))
    return false;
  const surface = /屏幕|画面|当前窗口|前台|这个窗口|屏上|桌面|截图|截取|跨窗|两个窗口|\b(?:screen|window|screenshot|display)\b/iu;
  const read = /查看|看看|看一下|看一眼|(?:只|仅)(?:看|读|截)|对比|比较|读出|读一下|读取|识别|核对|检查|观察|截取|截图|\b(?:read|inspect|check|look at|screenshot)\b/iu;
  const visible = /屏幕上|画面[中里上]|当前窗口|这个窗口|桌面上|\bon (?:the |my )?screen\b/iu;
  return (visible.test(order) && /什么|哪[个里]|多少|[吗呢]|\bwhat\b/iu.test(order)) ||
    (read.test(order) && (surface.test(order) || /这[份张个页]|当前|眼前|窗口|应用|[里中]的|页[眉脚]|图[中上]|文档[中里]/u.test(order)));
}

export function isPerceptionRequest(text: string, name: string, _args: Fields) {
  return ['mac_apps', 'mac_inspect', 'mac_screenshot'].includes(name) && isPerceptionIntent(text);
}

function sizeOf(value: unknown): Size {
  const bounds = value as Size | undefined;
  if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) ||
      bounds.width <= 0 || bounds.height <= 0) throw Error(changed);
  return { width: Math.floor(bounds.width), height: Math.floor(bounds.height) };
}

function sameWindow(reply: Fields, target: Target) {
  return reply.pid === target.pid && reply.window === target.window && reply.bundleId === target.bundleId;
}

function regionOnly(text: string, plan?: VoiceDesktopPlan) {
  if (plan) return !!plan.region && plan.region !== 'screen';
  return /(?:仅|只)(?:需|可以|能|允许|要)?(?:看|读|截|检查|核对|识别).{0,30}(?:局部|一[块部分行]|区域|页[脚眉]|[上下左右底顶](?:方|面|半|角|部))|(?:不要|别)(?:看|截)(?:全屏|整窗)/u.test(text);
}

function inside(allowed: PerceptionTarget['region'], region: PerceptionTarget['region']) {
  return !allowed || (!!region && region.x >= allowed.x && region.y >= allowed.y &&
    region.x + region.width <= allowed.x + allowed.width && region.y + region.height <= allowed.y + allowed.height);
}

function checkedCapture(args: Fields, target: Target, direct: boolean, text: string, plan?: VoiceDesktopPlan) {
  const capture = parsePerceptionTarget(args);
  if (target.pid !== capture.pid || target.window !== capture.window) throw Error(changed);
  const bounds = sizeOf(target.bounds);
  const { region } = capture;
  if (region) {
    if (region.x + region.width > bounds.width || region.y + region.height > bounds.height)
      throw Error('局部超出了目标窗口，请用窗口内的逻辑坐标。');
    if ((!direct || regionOnly(text,plan)) && region.width * region.height > bounds.width * bounds.height / 2)
      throw Error('局部过大。请缩小到所需内容，最多取窗口面积的一半。');
    if (regionOnly(text,plan) && (((plan ? plan.region === 'bottom' : /页脚|下半|底部/u.test(text)) && region.y < bounds.height / 2) ||
        ((plan ? plan.region === 'top' : /页眉|上半|顶部/u.test(text)) && region.y + region.height > bounds.height / 2) ||
        ((plan ? plan.region === 'left' : /左半/u.test(text)) && region.x + region.width > bounds.width / 2) ||
        ((plan ? plan.region === 'right' : /右半/u.test(text)) && region.x < bounds.width / 2)))
      throw Error('该局部超出本人指定的位置，未读取画面。');
  } else if (!direct || regionOnly(text,plan)) {
    throw Error('仅可申请明确的局部。请按已核对的窗口尺寸提供 scope=region 和 region，不能截取整窗或屏幕。');
  } else if (capture.scope === 'screen' && (plan ? plan.region !== 'screen' : /(?:只|仅).{0,20}窗口|(?:当前|这个|该)窗口/u.test(text) &&
      !/整个屏幕|跨窗|所有窗口|两个窗口|同时对比/u.test(text))) {
    throw Error('本人限定了窗口，不可改看屏幕。');
  }
  return { ...capture, scope: capture.scope ?? 'window' as const };
}

/** A small, explicit allowlist prevents full-window OCR or other windows from
 * hitching a ride on the result of a narrower native call. */
function captured(reply: Fields, target: Target, capture: PerceptionTarget) {
  const box = capture.region;
  const actual = reply.region as Fields | undefined;
  if (!sameWindow(reply, target) || reply.scope !== capture.scope ||
      (box ? !actual || actual.x !== box.x || actual.y !== box.y ||
        actual.width !== box.width || actual.height !== box.height : actual !== undefined))
    throw Error(changed);
  const { width, height, jpeg, recognized } = reply;
  if (typeof jpeg !== 'string' || !jpeg.startsWith('/9j/') || jpeg.length > 2_000_000 ||
      typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0 ||
      typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0)
    throw Error('无法核实局部或窗口画面，请改用文字。');
  return { width, height, jpeg, scope: capture.scope, region: box,
    recognized: typeof recognized === 'string' ? recognized.slice(0, 3600) : undefined };
}

function scopeLabel(scope: FreefallActivity['perception'], box?: PerceptionTarget['region']) {
  if (box) return `窗口局部 · 左 ${box.x}，上 ${box.y} · ${box.width} × ${box.height}`;
  if (scope === 'window') return '当前目标窗口';
  if (scope === 'screen') return '目标窗口所在的单个屏幕';
  return '当前窗口的可访问控件';
}

/** Per-turn, in-memory only. No input, launch, or system-permission actions. */
export class ScreenPerception {
  private readonly turns = new Map<string, Turn>();
  private readonly closed = new Set<string>();
  private readonly anchors = new Map<string, Anchor>();

  constructor(private readonly now: () => number = Date.now, private readonly changed?: (owner: string) => void) {}

  // Keep only a short-lived identity and geometry for a read-again utterance.
  // No frame, OCR, control values or one-time permission survive the turn.
  followup(owner: string, request: string, text: string, route: string, plan?: VoiceDesktopPlan) {
    const anchor = this.anchors.get(owner);
    if (!anchor) return;
    const words = text.replace(/^【语音转写】/u, '').trim();
    if (!request || this.closed.has(request) || anchor.modelId !== route || anchor.expires <= this.now() ||
        (plan ? !plan.reading || !plan.followup : !/^(?:那|那么)?(?:这次|现在|这回|刚才那[一块处页]+|同一(?:处|页|位置)|再看(?:看|一次|一下)|重新核对)(?:呢|怎么样|有变化吗|变了吗)?[？?。！!]*$/u.test(words))) {
      this.forget(owner);
      return;
    }
    if (anchor.request && anchor.request !== request) this.closeRequest(anchor.request);
    anchor.request = request;
    return plan ? text : '查看当前窗口，重新核对上次查看的范围。' + words;
  }

  private closeRequest(request: string) {
    this.closed.add(request);
    if (this.closed.size > 256) this.closed.delete(this.closed.values().next().value!);
  }

  forget(owner: string) {
    const reserved = this.anchors.get(owner)?.request;
    if (reserved) this.closeRequest(reserved);
    this.anchors.delete(owner);
  }

  private begin(input: ReadOptions, model: PerceptionModel) {
    const { owner, request, entryId } = input;
    if (this.closed.has(request)) throw Error(stopped);
    const prior = this.turns.get(owner);
    if (prior?.request === request) {
      if (prior.entryId !== entryId || prior.modelId !== model.id || prior.controller.signal.aborted) throw Error(stopped);
      if (prior.reading || prior.tickets.size) throw Error('请等待当前感知结果，再核对所需范围。');
      return prior;
    }
    const anchor = this.anchors.get(owner);
    const followup = anchor?.request === request ? anchor : undefined;
    if (followup) this.anchors.delete(owner);
    else this.forget(owner);
    if (prior) this.cancel(prior);
    if (input.voicePlan?.reading && input.voicePlan.followup && !followup) throw Error(changed);
    if (followup && (followup.expires <= this.now() || followup.modelId !== model.id)) {
      this.closeRequest(request);
      throw Error(changed);
    }
    const policy = input.policy();
    const turn: Turn = {
      owner, request, entryId, modelId: model.id, started: this.now(), anchor: followup,
      direct: policy.screenPerception === true, sensitive: policy.allowSensitive === true,
      controller: new AbortController(), tickets: new Map(),
      timer: setTimeout(() => this.cancel(turn), duration),
    };
    turn.timer.unref();
    this.turns.set(owner, turn);
    return turn;
  }

  private check(turn: Turn, input: ReadOptions) {
    if (this.turns.get(turn.owner) !== turn || turn.controller.signal.aborted || input.signal.aborted ||
        !input.valid() || this.now() < turn.started || this.now() >= turn.started + duration)
      throw Error(stopped);
    const policy = input.policy();
    if ((policy.screenPerception === true) !== turn.direct || (policy.allowSensitive === true) !== turn.sensitive)
      throw Error(stopped);
    if (!input.model || input.model.id !== turn.modelId || !input.model.valid() ||
        (input.name === 'mac_screenshot' && !inside(input.model.region, input.args.region as PerceptionTarget['region'])) ||
        (input.name === 'mac_screenshot' && !input.model.images)) throw Error(unavailable);
  }

  private cancel(turn: Turn, completed = false) {
    if (!completed && this.turns.get(turn.owner) === turn) this.forget(turn.owner);
    this.closeRequest(turn.request);
    clearTimeout(turn.timer);
    turn.controller.abort();
    turn.tickets.clear();
    const pending = turn.pending;
    turn.pending = undefined;
    pending?.decide?.(false);
    if (pending) this.changed?.(turn.owner);
  }

  stop(owner: string) {
    this.forget(owner);
    const turn = this.turns.get(owner);
    if (!turn || turn.controller.signal.aborted) return false;
    this.cancel(turn);
    return true;
  }

  end(request?: string) {
    if (request === undefined) for (const owner of this.anchors.keys()) this.forget(owner);
    for (const [owner, turn] of this.turns) {
      if (request !== undefined && turn.request !== request) continue;
      this.cancel(turn, !turn.pending && !turn.reading);
      this.turns.delete(owner);
    }
  }

  invalidate(owner: string, status: Fields) {
    if (status.accessibility !== true || status.screenCapture !== true) this.forget(owner);
    const turn = this.turns.get(owner);
    if (turn && (status.accessibility !== true ||
        (turn.pending && turn.pending.activity.perception !== 'controls' && status.screenCapture !== true)))
      this.cancel(turn);
  }

  active(owner: string) {
    const turn = this.turns.get(owner);
    return !!turn && !turn.controller.signal.aborted && !!(turn.pending || turn.reading || turn.tickets.size);
  }

  activity(owner: string) {
    const turn = this.turns.get(owner);
    if (!turn || turn.controller.signal.aborted || !turn.pending) return;
    return structuredClone(turn.pending.activity);
  }

  answer(owner: string, token: string, action: string) {
    const turn = this.turns.get(owner);
    const pending = turn?.pending;
    if (!turn || !pending || !token || token !== pending.activity.token) throw Error(stopped);
    if (action === 'perceptionStop' || this.now() >= turn.started + duration) {
      this.cancel(turn);
      return;
    }
    if (!pending.decide || !['perceptionDeny', 'perceptionAllow'].includes(action)) throw Error(stopped);
    if (action === 'perceptionDeny') return this.cancel(turn);
    const decide = pending.decide;
    pending.decide = undefined;
    pending.activity.phase = 'active';
    decide(true);
    this.changed?.(owner);
  }

  private async call(turn: Turn, input: ReadOptions, action: NativeAction, args: Fields = {}) {
    this.check(turn, input);
    const result = await input.native(action, args, AbortSignal.any([turn.controller.signal, input.signal]));
    this.check(turn, input);
    if (result.freefallPrivacy === 'protected' || result.foregroundBlocked === 'permission') {
      this.cancel(turn);
      input.notifyPrivate?.();
      throw Error('受保护步骤已停止感知。请本人接手，不要重试或索取私密内容。');
    }
    if (result.foregroundBlocked || result.dryRun) throw Error(changed);
    return result;
  }

  private async permission(turn: Turn, input: ReadOptions) {
    const status = await this.call(turn, input, 'status');
    if (status.accessibility !== true || (input.name === 'mac_screenshot' && status.screenCapture !== true))
      throw Error('系统未允许辅助功能或屏幕录制。请核对系统权限，或改用文字。');
  }

  private async target(turn: Turn, input: ReadOptions, previous?: Target): Promise<Target> {
    const bundleId = previous?.bundleId ?? input.bundleId;
    const reply = await this.call(turn, input, 'freefallTarget', {
      perceptionTarget: true, ...(bundleId && { bundleId }), ...(previous && { pid: previous.pid }),
    });
    const bounds = sizeOf(reply.bounds);
    if (typeof reply.pid !== 'number' || !Number.isSafeInteger(reply.pid) || reply.pid < 1 ||
        typeof reply.window !== 'string' || !reply.window || typeof reply.bundleId !== 'string' || !reply.bundleId ||
        (bundleId ? reply.bundleId !== bundleId : reply.frontmost !== true) ||
        (previous && !sameWindow(reply, previous)) ||
        (previous?.title && reply.title !== previous.title) ||
        (previous?.bounds && (previous.bounds.width !== bounds.width || previous.bounds.height !== bounds.height)))
      throw Error(changed);
    return { pid: reply.pid, window: reply.window, bundleId: reply.bundleId, bounds,
      title: typeof reply.title === 'string' ? reply.title.slice(0, 120) : undefined,
      app: typeof reply.app === 'string' && reply.app ? reply.app.slice(0, 120) : reply.bundleId };
  }

  private async present(turn: Turn, input: ReadOptions, target: Target, capture?: PerceptionTarget) {
    const box = capture?.region;
    const once = !!capture && !turn.direct;
    if (once && turn.asked) throw Error(stopped);
    const scope = capture?.scope ?? 'controls';
    const activity: FreefallActivity = {
      token: randomUUID(), requestId: input.request, entryId: input.entryId, voice: input.voice,
      app: target.app || target.bundleId, title: target.title, bundle: target.bundleId, phase: once ? 'confirm' : 'active',
      expiresAt: turn.started + duration, perceptionOnly: true, perception: scope,
      scopeLabel: !capture && (!turn.direct || input.model?.region || turn.anchor?.region || regionOnly(input.text,input.voicePlan)) ? '仅核对窗口尺寸' : scopeLabel(scope, box),
      modelLabel: input.model!.label,
      ...(box && { perceptionRegion: { ...box, windowWidth: target.bounds!.width, windowHeight: target.bounds!.height } }),
    };
    turn.pending = { activity };
    if (!once) {
      this.changed?.(input.owner);
      return;
    }
    turn.asked = true;
    const allowed = await new Promise<boolean>(resolve => {
      turn.pending!.decide = resolve;
      this.changed?.(input.owner);
    });
    if (!allowed) throw Error('本次没有读取画面。请本人直接口述或粘贴文字，不要再次申请。');
  }

  async read(input: ReadOptions): Promise<Fields> {
    const { owner, name, model, args, snapshot } = input;
    if (!input.entryId || !owner || !input.request || !input.valid() || input.signal.aborted) throw Error(stopped);
    if (!model?.id || !model.label || !model.valid() || (name === 'mac_screenshot' && !model.images)) throw Error(unavailable);
    if (name !== 'mac_inspect' && name !== 'mac_screenshot') throw Error('屏幕感知只允许读取。');
    if ((input.voice && !input.voicePlan) || (!snapshot && !(input.voicePlan ? input.voicePlan.reading : isPerceptionRequest(input.text, name, args)))) throw Error('请本人明确本次查看目标。');
    const turn = this.begin(input, model);
    const abort = () => this.cancel(turn);
    input.signal.addEventListener('abort', abort, { once: true });
    turn.reading = true;
    try {
      this.check(turn, input);
      let result: Fields;
      if (name === 'mac_inspect') {
        const { app, bundleId, ...rest } = args;
        if ((app !== undefined && !input.bundleId) || (bundleId !== undefined && bundleId !== input.bundleId) ||
            Object.keys(rest).some(key => key !== 'window')) throw Error(changed);
        if (turn.direct) checkMacAction(input.policy(), false, name, rest, 'personalPerception');
        await this.permission(turn, input);
        const target = await this.target(turn, input, turn.anchor?.target ?? snapshot ?? turn.target);
        if ((rest.window !== undefined && rest.window !== target.window) ||
            (input.bundleId && input.bundleId !== target.bundleId)) throw Error(changed);
        if (input.voicePlan?.app && !matchesVoiceApp(input.voicePlan.app,target.bundleId,target.app ?? target.bundleId)) throw Error(changed);
        if (input.voicePlan?.title && (typeof target.title !== 'string' ||
            !target.title.normalize('NFKC').split(/\s+[-–—·|]\s+/u).includes(input.voicePlan.title.normalize('NFKC')))) throw Error(changed);
        turn.target = target;
        await this.present(turn, input, target);
        const { pid, window, bounds } = target;
        const permitted = input.model?.region ?? turn.anchor?.region;
        if (turn.direct && !permitted && !regionOnly(input.text,input.voicePlan)) {
          const info = await this.call(turn, input, 'inspect', { pid, window, bundleId: target.bundleId, singleWindow: true });
          if (!sameWindow(info, target) || !Array.isArray(info.elements)) throw Error(changed);
          const elements = info.elements.map(({ label, role, value, x, y }) => ({ label, role, value, x, y }));
          result = { pid, window, bounds, app: target.app, elements, readOnly: true };
        } else {
          // No controls, titles or pixel data before a one-time grant.
          result = { pid, window, bounds, readOnly: true, ...(permitted && { allowedRegion: permitted }), next: '仅获得窗口尺寸。按任务需要申请 scope=region 的明确局部。' };
        }
      } else {
        const target = snapshot ?? turn.target;
        if (!target) throw Error('请先用 mac_inspect 核对当前目标，不要猜测窗口。');
        const capture = checkedCapture(args, target, turn.direct, input.text, input.voicePlan);
        if (!inside(turn.anchor?.region, capture.region) ||
            (turn.anchor && turn.anchor.scope !== 'screen' && capture.scope === 'screen'))
          throw Error('追问仅限上次核对范围，不读取外围。请本人明确新范围。');
        if (turn.asked) throw Error(stopped);
        await this.permission(turn, input);
        const current = await this.target(turn, input, target);
        await this.present(turn, input, current, capture);
        this.check(turn, input);
        checkMacAction(input.policy(), false, name, capture, turn.direct ? 'personalPerception' : 'personalRegionOnce');
        await this.permission(turn, input);
        await this.target(turn, input, current);
        result = captured(await this.call(turn, input, 'screenshot', { ...capture, bundleId: target.bundleId }), target, capture);
        turn.target = current;
      }
      await this.permission(turn, input);
      this.check(turn, input);
      const perceptionTicket = randomUUID();
      turn.tickets.set(perceptionTicket, input);
      return { ...result, perceptionTicket };
    } catch (error) {
      this.cancel(turn);
      throw error;
    } finally {
      input.signal.removeEventListener('abort', abort);
      turn.reading = false;
    }
  }

  /** Recheck live grants on the last Host round trip before provider fetch.
   * A ticket cannot be reused for a retry, another model, or a later turn. */
  async checkDispatch(owner: string, request: string | undefined, route: string, tickets: string[]) {
    const turn = this.turns.get(owner);
    if (!turn || !request || turn.request !== request || turn.modelId !== route ||
        !Array.isArray(tickets) || tickets.length !== 1) return false;
    const input = turn.tickets.get(tickets[0]);
    if (!input) return false;
    turn.tickets.delete(tickets[0]);
    turn.reading = true;
    try {
      await this.permission(turn, input);
      if (turn.target) await this.target(turn, input, turn.target);
      this.check(turn, input);
      turn.pending = undefined;
      this.changed?.(owner);
      this.check(turn, input);
      const target = turn.target;
      if (target && !input.snapshot && (input.name === 'mac_screenshot' || (turn.direct && !turn.anchor?.region &&
          !input.model?.region && !regionOnly(input.text,input.voicePlan)))) {
        const capture = input.name === 'mac_screenshot' ? parsePerceptionTarget(input.args) : undefined;
        this.anchors.set(owner, { target: { ...target, title: undefined }, modelId: route,
          scope: capture?.scope, region: capture?.region, expires: this.now() + duration });
      }
      return true;
    } catch {
      this.cancel(turn);
      return false;
    } finally {
      turn.reading = false;
    }
  }
}
