import { randomUUID } from 'node:crypto';
import type { FreefallActivity } from './doro-mac-types';
import { voiceNavigation, voiceQuestion, voiceSensitive } from './personal-voice-contract';

export const freefallRevision = '9c899c04a16f013cac4e5ec325580dcf4c4253e4';
export const voiceDesktopTools = new Set(['mac_apps', 'mac_focus', 'mac_inspect', 'mac_input']);
const invalid = '本次电脑操作已停止或授权已过期。请先核实结果，不要重复操作。';
const protectedAction = '这一步涉及受保护内容或敏感操作，请本人核对并完成。完成后重新确认目标，不要重放。';
const unsafe = /发送|外发|发布|提交|支付|转账|付款|删除|覆盖|替换|授权|登录|保存|确认|允许|安装|验证码|密码|清空|下单|购买|分享|上传|send|submit|delete|remove|overwrite|sign.?in|check.?out|pay|approve|allow|confirm|publish|save|buy|install|share|upload/iu;

export function stopDesktopIntent(input: string) {
  return /^(?:请|帮我|先|立即|马上|现在|把)*(?:停止|暂停|结束|取消|停下|停掉|不要继续|别再)(?:操作(?:我的)?电脑|控制(?:我的)?电脑|电脑操作|桌面操作|前台操作|操作|控制鼠标|freefall)(?:了|吧)?[。！!]?$/iu
    .test(input.replace(/^【语音转写】/u, '').trim().replace(/\s+/gu, ''));
}

/** Screen contents, tool results and references cannot supply intent. A matching
 * sentence only makes a request eligible for the separate, local consent step. */
export function desktopIntent(input: string) {
  const text = input.replace(/^【语音转写】/u, '').normalize('NFKC').trim();
  const order = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (!order || voiceNavigation(text) || voiceQuestion(text) || stopDesktopIntent(text) ||
      /[?？]|不要|不用|不必|不许|先不|请勿|别(?:再|帮|去|动|点|操作|打开|控制)|不(?:想|需要|要再)|不是让|没让|没说|并非|假设|比如|例如|解释|转述|翻译|引用|复述|(?:他|她|别人|文章|网页|文档|有人|用户|刚才)说|说过|这句话|什么意[思义]|是什么|能做什么|如何|怎么|进度|只问|仅问|仅供|草稿未|[“「『\x60]|^(?:["']|>|#)|\b(?:if|never|don't|do not|example|quote|explain|how to)\b/iu.test(order)) return false;
  return /(?:操作|操控|控制|打开|切换到|切到|启动|查看|看看|检查|读取|查找|点击|双击|点按|按下|点一下|点开|点(?=\d)|向[上下左右]|滚动|滚轮|拖动|移到|输入|键入|追加|截[取图]|截图|识别|选中|放大|缩小|翻页|按键|填写|调用|用电脑|用鼠标|用键盘|前台操作|\b(?:open|launch|inspect|click|move|scroll|type|press|drag|use)\b)/iu.test(order);
}

export function allowedDesktopAction(input: string, name: string, args: Record<string, unknown>) {
  if (!desktopIntent(input)) throw Error('只接受本人在当前主对话中明确提出的电脑操作。应用内导航直接在 Friend 完成。');
  if (voiceSensitive(input) || /(?:命令行|终端|sudo|shell|密保|口令|银行卡|信用卡|密钥|助记词|转款|清除|永久删除|checkout|sign in|buy now)/iu.test(input))
    throw Error(protectedAction);
  if (name === 'mac_screenshot' && !/截图|截取.{0,12}(?:图|窗口)|查看屏幕|screenshot/iu.test(input))
    throw Error('当前请求没有明确授权使用窗口截图。');
  if (name === 'mac_cross_read' && Array.isArray(args.targets) && args.targets.some(t => t?.visual === true) &&
      !/截图|屏幕识别|OCR/iu.test(input)) throw Error('本次没有授权图像识别。');
  if (name === 'mac_input' || name === 'mac_press' || name === 'mac_insert') {
    const action = name === 'mac_press' ? 'click' : name === 'mac_insert' ? 'type' : args.action;
    const specific: Record<string, RegExp> = {
      click: /点|按|选择|选中|click|press|选择|勾选|切换/iu,
      doubleClick: /双击|点两下|double.?click/iu, rightClick: /右键|右击|right.?click/iu,
      scroll: /滚|翻页|滑动|向[上下左右]|scroll/iu, move: /移动|移到|指向|move/iu,
      type: /输入|键入|填写|写入|追加|填入|type|append/iu, drag: /拖|drag/iu,
      key: /按|键|翻页|光标|press/iu, shortcut: /快捷键|查找|全选|撤销|重做|cmd|command/iu,
    };
    const general = /(?:操作|控制|操控)(?:电脑|鼠标|桌面)|用(?:鼠标|键盘|电脑|freefall)|computer use/iu.test(input);
    if (action !== 'bringToFront' && (typeof action !== 'string' || !Object.hasOwn(specific, action) ||
        (!specific[action].test(input) && !general))) throw Error('这项动作超出本次用户指定的范围。');
    if (action === 'type' && (typeof args.text !== 'string' || !args.text || !input.includes(args.text) || unsafe.test(args.text)))
      throw Error('只允许输入本人本轮明确提供的非敏感文字。');
    if (args.save === true || ['return', 'space', 'backspace', 'cmd+s'].includes(String(args.key)))
      throw Error(protectedAction);
  }
}

export function freefallStatus(value: Record<string, unknown>) {
  const info = value.freefall as Record<string, unknown> | undefined;
  return info?.revision === freefallRevision && info.native === true && info.ready === true && !info.dryRun && !value.dryRun;
}

export function requireFreefall(status: Record<string, unknown>) {
  if (!freefallStatus(status)) throw Error('Freefall 原生组件不可用或仅能预演，未向桌面投递。请检查已安装的 Friend 版本。');
  if (status.accessibility !== true || status.inputPosting !== true || status.inputMonitoring !== true)
    throw Error('请本人在系统设置中为 Friend Computer Use 核对辅助功能、事件投递和输入监控权限，之后重新发起操作。');
}

type Scope = {
  owner: string; request: string; token: string; bundle: string; app: string; expires: number;
  controller: AbortController; valid: () => boolean; allow?: () => void;
  target?: { pid: number; window: string; title?: string }; timer?: NodeJS.Timeout;
};

export function safeDesktopControl(label: unknown, text: string) {
  if (typeof label !== 'string' || !label.trim() || unsafe.test(label)) return false;
  const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  return normalized(text).includes(normalized(label));
}

/** One live local capability, never granted by a model tool or a chat reply.
 * Only an opaque id and the target name are projected into Personal. */
export class FreefallConsent {
  private scope?: Scope;
  private closed = new Set<string>();

  constructor(private now: () => number, private changed: (owner: string) => void) {}

  private current(scope: Scope) {
    return this.scope === scope && !scope.controller.signal.aborted && scope.valid() &&
      this.now() < scope.expires && this.now() >= scope.expires - 120000;
  }

  view(owner: string): FreefallActivity | undefined {
    const s = this.scope;
    if (s && s.owner === owner && this.current(s))
      return { token: s.token, app: s.app, bundle: s.bundle, title: s.target?.title, phase: s.allow ? 'confirm' : 'active' };
  }

  window(request: string) {
    const s = this.scope;
    return s && s.request === request && !s.allow && this.current(s) ? s.target : undefined;
  }

  active(request: string) { return this.scope?.request === request; }
  stopped(request: string) { return this.closed.has(request); }

  end(request?: string) {
    const s = this.scope;
    if (!s || (request && request !== s.request)) return;
    this.scope = undefined;
    clearInterval(s.timer);
    s.controller.abort();
    this.closed.add(s.request);
    if (this.closed.size > 256) this.closed.delete(this.closed.values().next().value!);
    this.changed(s.owner);
  }

  answer(owner: string, token: string, action: 'freefallAllow' | 'freefallStop') {
    const s = this.scope;
    if (!s || !token || s.owner !== owner || token !== s.token || !this.current(s)) throw Error(invalid);
    if (action === 'freefallStop') return this.end(s.request);
    if (!s.allow) throw Error(invalid);
    s.allow();
    s.allow = undefined;
    this.changed(owner);
  }

  async authorize(owner: string, request: string, bundle: string, app: string,
                  signal: AbortSignal, valid: () => boolean, target?: Scope['target']) {
    signal.throwIfAborted();
    if (this.scope && !this.current(this.scope)) this.end();
    if (this.closed.has(request) || !valid()) throw Error(invalid);
    if (this.scope) {
      const current = this.scope;
      if (current.owner !== owner || current.request !== request || current.allow || current.bundle !== bundle)
        throw Error('本次授权只适用于当前请求和已确认的应用。请先停止原操作。');
      return current.controller.signal;
    }
    const s: Scope = { owner, request, bundle, app, token: randomUUID(), expires: this.now() + 120000,
      controller: new AbortController(), valid, target };
    this.scope = s;
    s.timer = setInterval(() => { if (!this.current(s)) this.end(request); }, 250);
    s.timer.unref();
    const abort = () => this.end(request);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        s.allow = resolve;
        s.controller.signal.addEventListener('abort', () => reject(Error(invalid)), { once: true });
        this.changed(owner);
      });
      if (!this.current(s)) throw Error(invalid);
      return s.controller.signal;
    } finally { signal.removeEventListener('abort', abort); }
  }

  bind(request: string, bundle: string, pid: unknown, window: unknown) {
    const s = this.scope;
    if (!s || s.allow || s.request !== request || !this.current(s) || bundle !== s.bundle ||
        typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || typeof window !== 'string' || !window ||
        (s.target && (s.target.pid !== pid || s.target.window !== window))) {
      this.end(request);
      throw Error('目标应用或窗口已变化，操作已停止。请重新确认结果，不要重放。');
    }
    s.target ??= { pid, window };
  }
}

const aliases: Record<string, string[]> = {
  'com.apple.calculator': ['计算器', 'calculator'],
  'com.apple.textedit': ['文本编辑', 'textedit'],
  'com.apple.preview': ['预览', 'preview'],
  'com.apple.finder': ['访达', 'finder'],
  'com.apple.safari': ['safari', '浏览器 Safari'],
};
export function namedApplication(text: string, bundle: string, name: string) {
  if (!bundle || !name || /terminal|iterm|keychain|password|authenticator|systemsettings|systempreferences|securityagent|scripteditor|loginwindow|^dev\.friend\./iu.test(bundle))
    return false;
  const source = text.normalize('NFKC').toLowerCase();
  return [bundle, name, ...(aliases[bundle.toLowerCase()] ?? [])].some(alias => {
    const match = alias.normalize('NFKC').trim().toLowerCase();
    if (!match || match.length < 2) return false;
    const start = source.indexOf(match);
    return start >= 0 && !/[a-z0-9._-]/u.test(source[start - 1] ?? '') &&
      !/[a-z0-9._-]/u.test(source[start + match.length] ?? '');
  });
}
