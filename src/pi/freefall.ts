import { desktopFields } from './freefall-fields';
export { FreefallConsent } from './freefall-consent';
import type { VoiceDesktopPlan } from './freefall-voice';
import { desktopSubject, desktopCalculation, desktopSavedAppend, type DesktopPlan } from './freefall-plan';
import { arithmeticButton } from './freefall-arithmetic';
import { sceneActionText as actionText } from './personal-voice-contract';
import { desktopIntent } from './freefall-intent';
export { desktopIntent, explicitDesktopStop, stopDesktopIntent } from './freefall-intent';

function typedSensitive(text:string,allowSensitive=false) {
  // Only mask the negated verb in an explicit draft request. An additional
  // imperative, recipient transfer or grant must still go to manual review.
  text=actionText(text,allowSensitive);
  const prose=/(?:拟|起草|草稿|写|润色|改稿).{0,40}(?:信|消息|邮件|通知|草稿)|只拟不发/u.test(text)
    ? text.replace(/(?:不要|不用|不准|不能|别|不得|禁止|暂不)(?:直接|立即|现在)?(?:发送|发出去|外发)(?=$|[，,。.!！\s])/gu,'')
    : text;
  return /(?:转发|群发|外发|发给|发至|发出去|发送|发吧|寄给|发布到|发邮件|发到|发一下|同步到|通知(?:给|一下)?(?:大家|他们)|共享给|共享到|转给|推给|寄出|上传|付款|下单|转账|支付给|购买|删(?:除|了|掉|去|光|文件|原|报告)|清空|覆盖|替换原|授予|授权|批准|开放权限|允许访问|同意访问|允许本次|同意执行|共享权限|改权限|开权限|密码|验证码|密钥|登录|执行命令|终端|脚本|打电话|推送到|提交到|永久|定时执行|自动执行|每[日周月天]|send\b|delete\b|overwrite\b|publish\b|upload\b|pay\b|password\b)/iu.test(prose);
}

export const freefallRevision = '9c899c04a16f013cac4e5ec325580dcf4c4253e4';
export const voiceDesktopTools = new Set(['mac_apps', 'mac_focus', 'mac_inspect', 'mac_input', 'mac_insert', 'mac_screenshot', 'mac_calculate', 'mac_note']);
const protectedAction = '这一步涉及受保护内容或敏感操作，请本人核对并完成。完成后重新确认目标，不要重放。';
const unsafe = /发送|外发|发布|提交|支付|转账|付款|删除|覆盖|替换|授权|登录|保存|确认|允许|安装|验证码|密码|清空|下单|购买|分享|上传|send|submit|delete|remove|overwrite|sign.?in|check.?out|pay|approve|allow|confirm|publish|save|buy|install|share|upload/iu;
const systemIntent = /(?:命令行|终端|sudo|shell|密保|口令|密钥|助记词|验证码|密码|sign.?in|log.?in)/iu;
const detailControl = /^(?:查看|打开)?(?:支付|付款|转账|登录)(?:详情|明细|记录|历史|说明)$|^(?:view )?(?:payment|sign in) (?:details|history)$/iu;

export function allowedDesktopAction(input: string, name: string, args: Record<string, unknown>,
                                     allowSensitive = false, screenPerception = false, perceptionRequest = false,
                                     automatic = false) {
  const observation = perceptionRequest && ['mac_apps', 'mac_inspect', 'mac_screenshot'].includes(name);
  if (!observation && !desktopIntent(input)) throw Error('只接受本人在当前主对话中明确提出的电脑操作。应用内导航直接在 Friend 完成。');
  const requested = actionText(input, allowSensitive);
  if ('allowSensitive' in args || 'screenPerception' in args || 'preauthorized' in args) throw Error('授权范围仅由本人设置。');
  // In automatic mode, the acted-on target and the native control determine
  // risk. Ordinary quoted content can mention actions without invoking them.
  const command = automatic ? requested.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '') : requested;
  if (systemIntent.test(command) || (!automatic && (typedSensitive(requested) ||
      /银行卡|信用卡|转款|清除|永久删除|checkout|buy now/iu.test(command))))
    throw Error(protectedAction);
  const calculation = desktopCalculation(input);
  if (name === 'mac_calculate' && !calculation) throw Error('请核对要计算的项目、数字和运算。');
  if (name === 'mac_note' && !/追加|记到|记入|记在|写到|写入|接在|补到|核对|复查|检查/u.test(input))
    throw Error('本轮未指定要追加或核对的笔记。');
  if (name === 'mac_screenshot' && !screenPerception && args.scope !== 'region' && !/截图|截取.{0,12}(?:图|窗口)|查看屏幕|screenshot/iu.test(input))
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
    const form = desktopFields(input);
    const fieldAction = form && (action === 'click' || (action === 'type' && form.fields.some(field => field.text === args.text)));
    const general = /(?:操作|控制|操控)(?:电脑|鼠标|桌面)|用(?:鼠标|键盘|电脑|freefall)|computer use/iu.test(input);
    if (action !== 'bringToFront' && (typeof action !== 'string' || !Object.hasOwn(specific, action) ||
        (!specific[action].test(input) && !general && !fieldAction && !(action === 'click' && calculation)))) throw Error('这项动作超出本次用户指定的范围。');
    if (action === 'type' && (typeof args.text !== 'string' || !args.text || !input.includes(args.text) ||
        (automatic ? systemIntent.test(args.text) : unsafe.test(args.text))))
      throw Error('只允许输入本人本轮明确提供的非敏感文字。');
    if ((args.save === true && !(automatic && name === 'mac_insert' && desktopSavedAppend(input)?.text === args.text)) ||
        ['return', 'space', 'backspace', 'cmd+s'].includes(String(args.key)))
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

export function safeDesktopControl(label: unknown, text: string, allowSensitive = false, automatic = false, plan?: DesktopPlan) {
  if (typeof label !== 'string' || !label.trim() ||
      (unsafe.test(label) && !(automatic && allowSensitive && detailControl.test(label)))) return false;
  if (plan) {
    const key = arithmeticButton(label);
    return plan.steps.some(step => ['click','rightClick','doubleClick'].includes(step.kind) &&
      (key && step.input === key || step.input?.normalize('NFKC').trim().toLowerCase() === label.normalize('NFKC').trim().toLowerCase()));
  }
  if (!automatic && typedSensitive(actionText(text, allowSensitive))) return false;
  const key = arithmeticButton(label);
  if (key) {
    const calculation = desktopCalculation(text);
    if (calculation) {
      const { left, operator, right, groups } = calculation;
      return (String(left) + operator + right + '=' + (groups ? '÷' + groups : '')).includes(key);
    }
    const clicks = text.matchAll(/(?:点(?:击|一下|按)?|按下|双击|右击|click|press)\s*(?:数字|按键|按钮)?\s*[“「『"]?([零〇一二两三四五六七八九\d])(?![零〇一二两三四五六七八九\d])/giu);
    if (Array.from(clicks).some(match => arithmeticButton(match[1]) === key)) return true;
  }
  const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  return normalized(text).includes(normalized(label));
}

const blockedBundle = /terminal|iterm|keychain|password|authenticator|systemsettings|systempreferences|securityagent|scripteditor|loginwindow|^dev\.friend\./iu;
const aliases: Record<string, string[]> = {
  'com.apple.calculator': ['计算器', 'calculator'],
  'com.apple.stickies': ['便笺', '便签', 'stickies'],
  'com.apple.notes': ['备忘录', 'notes'],
  'com.apple.textedit': ['文本编辑', 'textedit'],
  'com.apple.preview': ['预览', 'preview'],
  'com.apple.finder': ['访达', 'finder'],
  'com.apple.safari': ['safari', '浏览器 Safari'],
};
export function applicationNameInRequest(text: string, bundle: string, name: string) {
  if (!bundle || !name || blockedBundle.test(bundle))
    return;
  const source = desktopSubject(text).normalize('NFKC').toLowerCase();
  return [bundle, name, ...(aliases[bundle.toLowerCase()] ?? [])].find(alias => {
    const match = alias.normalize('NFKC').trim().toLowerCase();
    if (!match || match.length < 2) return false;
    const start = source.indexOf(match);
    return start >= 0 && !/[a-z0-9._-]/u.test(source[start - 1] ?? '') &&
      !/[a-z0-9._-]/u.test(source[start + match.length] ?? '');
  });
}

export function namedApplication(text: string, bundle: string, name: string) {
  return !!applicationNameInRequest(text, bundle, name);
}

/** The application name was selected by the intent tool and grounded in
 * the user's turn, or pinned in the preceding same-window receipt. */
export function matchesVoiceApp(wanted: string | undefined, bundle: string, name: string) {
  if (!wanted || wanted.trim().length < 2 || !bundle || !name || blockedBundle.test(bundle)) return false;
  const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
  return [bundle, name, ...(aliases[bundle.toLowerCase()] ?? [])].some(item => normalize(wanted) === normalize(item));
}

export function voiceActionAllowed(plan: VoiceDesktopPlan, name: string, args: Record<string, unknown>,
                                   automatic: boolean, allowSensitive: boolean, screenPerception: boolean) {
  if (!voiceDesktopTools.has(name) || (plan.reading && !['mac_apps','mac_inspect','mac_screenshot'].includes(name)) ||
      (!!plan.note && !['mac_apps','mac_note'].includes(name)) || (name === 'mac_note' && !plan.note) ||
      (name === 'mac_calculate' && !plan.calculation) ||
      (name === 'mac_screenshot' && !screenPerception && args.scope !== 'region'))
    throw Error('这项动作超出本次用户指定的范围。');
  const fields = [plan.app, plan.title, plan.note?.text, plan.note?.title, ...plan.steps.map(s => s.app)];
  if (fields.some(value => value && (systemIntent.test(value) || (!automatic && !allowSensitive && unsafe.test(value)))))
    throw Error(protectedAction);
  if (name === 'mac_input' || name === 'mac_insert') {
    const kind = name === 'mac_insert' ? 'append' : args.action;
    if (kind === 'type' || kind === 'append') {
      if (typeof args.text !== 'string' || !plan.steps.some(step => step.kind === kind && step.input === args.text &&
            (args.save === true) === !!step.save) || (automatic ? systemIntent : unsafe).test(args.text))
        throw Error('只允许输入本人本轮明确提供的非敏感文字。');
    }
    if ((args.save === true && !(automatic && name === 'mac_insert')) ||
        ['return', 'space', 'backspace', 'cmd+s'].includes(String(args.key))) throw Error(protectedAction);
  }
}

export function voiceLaunchAllowed(voice: VoiceDesktopPlan, bundle:string, app:string) {
  return (voice.launch && matchesVoiceApp(voice.app,bundle,app)) ||
    voice.steps.some(step => step.kind === 'open' && matchesVoiceApp(step.app ?? voice.app,bundle,app));
}

export function voiceWindowPlan(voice: VoiceDesktopPlan, bundle: string, app: string, title?: string): DesktopPlan {
  const steps = voice.steps.filter(step => matchesVoiceApp(step.app ?? voice.app,bundle,app));
  const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();
  const saved = steps.some(step => step.save);
  if (!steps.length || (saved && (bundle !== 'com.apple.TextEdit' || !title || !voice.title ||
      normalize(title) !== normalize(voice.title))) ||
      (voice.title && (!title || !normalize(title).split(/\s+[-–—·|]\s+/u).includes(normalize(voice.title)))))
    throw Error('目标窗口或范围已变化。');
  return {steps, launch:voiceLaunchAllowed(voice,bundle,app), ...(voice.calculation && {calculation:voice.calculation})};
}
