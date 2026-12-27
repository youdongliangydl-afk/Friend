export { FreefallConsent } from './freefall-consent';
import { desktopSubject } from './freefall-plan';
import { voiceNavigation, voiceQuestion, voiceSensitive } from './personal-voice-contract';

export const freefallRevision = '9c899c04a16f013cac4e5ec325580dcf4c4253e4';
export const voiceDesktopTools = new Set(['mac_apps', 'mac_focus', 'mac_inspect', 'mac_input']);
const protectedAction = '这一步涉及受保护内容或敏感操作，请本人核对并完成。完成后重新确认目标，不要重放。';
const unsafe = /发送|外发|发布|提交|支付|转账|付款|删除|覆盖|替换|授权|登录|保存|确认|允许|安装|验证码|密码|清空|下单|购买|分享|上传|send|submit|delete|remove|overwrite|sign.?in|check.?out|pay|approve|allow|confirm|publish|save|buy|install|share|upload/iu;

export function stopDesktopIntent(input: string) {
  return explicitDesktopStop(input) ||
    /^(?:现在|接下来)?我来接手(?:吧|了)?[。！!]?$/u.test(input.replace(/^【语音转写】/u, '').replace(/\s+/gu, ''));
}

export function explicitDesktopStop(input: string) {
  const words = input.replace(/^【语音转写】/u, '').trim().replace(/\s+/gu, '');
  return /^(?:请|帮我|先|立即|马上|现在|把)*(?:停止|暂停|结束|取消|停下|停掉|不要继续|别再)(?:操作(?:我的)?电脑|控制(?:我的)?电脑|电脑操作|桌面操作|前台操作|操作|控制鼠标|freefall)(?:了|吧)?[。！!]?$/iu
    .test(words);
}

/** Screen contents, tool results and references cannot supply intent. A matching
 * sentence only makes a request eligible for the separate, local consent step. */
export function desktopIntent(input: string) {
  const text = input.replace(/^【语音转写】/u, '').normalize('NFKC').trim();
  const order = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (!order.trim() || /[\r\n]/u.test(text) || voiceNavigation(text) || voiceQuestion(text) || stopDesktopIntent(text) ||
      /[?？]|不要|不用|不必|不许|先不|请勿|别(?:再|帮|去|动|点|操作|打开|控制)|不(?:想|需要|要再)|不是让|没让|没说|并非|假设|比如|例如|解释|转述|翻译|引用|复述|(?:他|她|别人|文章|网页|文档|有人|用户|刚才)说|说过|这句话|什么意[思义]|是什么|能做什么|如何|怎么|进度|只问|仅问|仅供|草稿未|[“「『\x60]|^(?:["']|>|#)|\b(?:if|never|don't|do not|example|quote|explain|how to)\b/iu.test(order)) return false;
  if (/(?:别|不要|不得|无需|禁止|不应|并不|没必要|能不能|可不可以|可以吗|是否|要不要|能否|想知道|该不该|如果|假如|一旦|只有|万一|等到|要是|的话|否则|当.{0,30}时|可能|建议|示例|照着说|说了|表示|要求我|让我|提到|刚才|刚刚|以前|曾经|昨天|上次|转写|听写|听到|口述|教程|教我|步骤|方法|怎样|为何|请问|[吗呢嘛呀][。!！.]?$|\b(?:would|could|can|should|said|suppose|why|what|how|unless)\b)/iu.test(order)) return false;
  const start = order.trim().replace(/^(?:(?:嗯|好|好的|现在|请你|请|帮我|帮忙|麻烦你|麻烦|需要你|给我|你|先|直接)[,，\s]*)+/u, '');
  if (!/^(?:在|把|用|到|将|使用|操作|操控|控制|打开|切换到|切到|启动|查看|看看|检查|读取|查找|点击|双击|点按|按下|点一下|点开|向[上下左右]|滚动|拖动|移动|输入|键入|写入|追加|截取|截图|选中|放大|缩小|翻页|填写|调用|前台操作|freefall|[\p{L}\p{N} ._-]{1,32}(?:里|中|内)[,，\s]*(?:输入|点击|键入|滚动|追加)|(?:please\s+)?(?:open|launch|inspect|click|move|scroll|type|press|drag|use)\b)/iu.test(start)) return false;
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

export function safeDesktopControl(label: unknown, text: string) {
  if (typeof label !== 'string' || !label.trim() || unsafe.test(label)) return false;
  const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  return normalized(text).includes(normalized(label));
}

const aliases: Record<string, string[]> = {
  'com.apple.calculator': ['计算器', 'calculator'],
  'com.apple.textedit': ['文本编辑', 'textedit'],
  'com.apple.preview': ['预览', 'preview'],
  'com.apple.finder': ['访达', 'finder'],
  'com.apple.safari': ['safari', '浏览器 Safari'],
};
export function applicationNameInRequest(text: string, bundle: string, name: string) {
  if (!bundle || !name || /terminal|iterm|keychain|password|authenticator|systemsettings|systempreferences|securityagent|scripteditor|loginwindow|^dev\.friend\./iu.test(bundle))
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
