import { voiceNavigation, voiceQuestion } from './personal-voice-contract';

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

/** A visual hint for a local draft only. Generic requests to read project
 * material and application-internal navigation are not desktop gestures. */
export function desktopDraft(text: string) {
  if (!text || text.length > 8000 || !desktopIntent(text)) return false;
  const order = text.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (/窗口|键盘|屏幕|电脑|鼠标|桌面|应用|前台|截[图取]|点击|点按|双击|右击|点一下|按下|拖动|输入|键入|填入|滚动|(?:里|中|内).{0,12}(?:写入|追加|填写)|\b(?:freefall|click|type|press|drag|scroll|launch|window|screenshot)\b/iu.test(order))
    return true;
  return /(?:打开|切换到|切到|启动|\bopen\s+)[\p{L}\p{N} _-]{2,48}[。.!！]?$/iu.test(order) &&
    !/文件|报告|项目|事项|资料|成果|原表|简报|交付|预览页|设置|对话|历史|任务|链接|文档/u.test(order);
}
