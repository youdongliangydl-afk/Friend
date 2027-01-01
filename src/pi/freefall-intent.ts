import { desktopFields } from './freefall-fields';
import { desktopCalculation, desktopSplit } from './freefall-arithmetic';
// Keyboard-only eligibility for the typed composer. Voice operations arrive as
// an already scoped plan and never consult these text heuristics.
const chinese='零一二三四五六七八九';
function pageNumber(s:string) {
  const n=s.normalize('NFKC').replaceAll('两','二').replaceAll('〇','零');
  if (/^\d{1,4}$/u.test(n)) return Number(n);
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(n)) {
    const [l,r]=n.split('十');
    return (l ? chinese.indexOf(l) : 1)*10+(r ? chinese.indexOf(r) : 0);
  }
  return n.length===1 ? chinese.indexOf(n) : 0;
}
/** UI-only navigation. No path, shell command or permission is inferred. */
function typedNavigation(text:string) {
  const request=text.normalize('NFKC').trim();
  // A preceding observation may qualify a read-only display request. Never
  // skip a negation, a question or another action to guess a command.
  const tail=request.match(/^([^,。!?？]{1,28})[,。]\s*((?:帮我|请|麻烦)?(?:放大字幕|打开原表|查看原表|展开核对依据)(?:看看|一下|吧)?[。!]?)$/u);
  const s=(tail&&!/别|不|不要|没有|无需|如果|能否|是否|假如|可以|发给|修改|改成|删|取消|停止|说|授权|写入/u.test(tail[1])?tail[2]:request).replace(/[\s,。.!！]/gu,'').replace(/^(?:请|麻烦|帮我|请你|你|先|帮忙)+/u,'');
  if (/^(?:放大字幕|专注(?:听|显示|通话|模式)|进入专注模式|切(?:换)?到专注模式|字幕放大(?:一点)?)$/u.test(s))return {kind:'focus'};
  if (/^(?:收起(?:通话|字幕)?|退出专注(?:模式)?|字幕缩小)$/u.test(s))return {kind:'compact'};
  if (/^(?:回(?:到)?主对话|返回(?:主对话|对话)?|关(?:闭|掉)(?:预览|文档))$/u.test(s)) return {kind:'back'};
  if (/^(?:把|给我)?(?:打开|看看|查看|展开|切到|回到|展示|显示|看下|看一下)(?:这份|刚才的|当前的)?(?:原表|原始资料|原始数据|来源|核对依据|数据来源|原始表格|订单原表)(?:我看看|看看|吧|一下)?$/u.test(s) ||
      /^(?:把)?(?:原表|原始资料|原始数据|核对依据)(?:打开|展开|展示)(?:我看看|看看|吧|一下)?$/u.test(s)) return {kind:'source'};
  if (/^(?:把)?(?:打开|回到|查看|看看|预览)(?:刚才的|这个|这份|最新的)?(?:简报|报告|文档|文件|成果|交付物)(?:看看|吧)?$/u.test(s)) return {kind:'report'};
  const m=s.match(/^(?:把|给我)?(?:翻到|打开|看下|切换到|切到|查看|显示|看|去|跳到|回到|翻开|看一下)?(?:这份|当前|那个|刚才的)?(?:文件|简报|报告|文档)?的?第?([〇零一二三四五六七八九十两\d]{1,4})页(?:打开|翻开|给我看看|看一下|展示)?(?:让我看看|我看看|我看下|我看一下|吧|看看)?$/u);
  if (m) {const page=pageNumber(m[1]);if(page>=1&&page<=9999)return {kind:'page',page}}
}
function typedQuestion(text:string) {
  return /[?？]$|为什么|怎么(?:样|了|回事|做|算)|是不是|有没有|多少|到哪(?:里)?了|进度如何|做好了没|几点|哪天|哪份|什么(?:情况|进度|意思)|[吗呢嘛][。！!]?\s*$|先(?:别|不)|不用(?:做(?!了)|执行)|只(?:问|想问|告诉我|读|看看|是问)|能否|是否|假如|如果/u.test(text);
}
function typedWithdrawal(raw:string) {
  const text=raw.normalize('NFKC').replace(/^【语音转写】/u,'').replace(/\s+/gu,'').replace(/[,。.!;…]+$/u,'');
  const tail=/(?:请|先|还是|现在|马上)?(?:取消(?:掉|这(?:次|步|条)(?:操作|指令|请求)?)?|算了|(?:别|不要)(?:再|继续)?(?:点(?:击)?|按(?:下)?|操作|输入|写入))(?:了|吧|啦)?$/u.exec(text);
  if(!tail)return false;
  if(!tail.index)return true;
  const prior=text.slice(0,tail.index);
  if(/[?]|如果|假如|比如|例如|引用|复述|转述|解释|如何|为什么|怎么|是否|能否|要不要|可以吗|这句话|(?:他|她|有人|别人|我|你|没)说|说的是|提到|读作|原话|(?:确定|确认|同意|拒绝)[,。.;…]+$/u.test(prior))return false;
  if(/[,。.!;…]$/u.test(prior))return true;
  if(/(?:不|不要|不用|无需|不想|不许|别|勿|没有|没|已|已经|被|会|可|可以|能|无法|是否|按钮是|叫做|名为|改成|显示为|点击|点按|点|按下|按|选择|输入|键入|填写|打开|选中|点一下|双击|右击|点击一下|按一下)$/u.test(prior))
    return false;
  return /点击|点按|点一下|双击|右击|按下|按一下|(?:点|按|按键)(?=数字|按键|按钮|[\d零〇一二两三四五六七八九])|选择|选中|打开|启动|滚动|拖动|移动|输入|键入|填写|写入|追加|记到|计算一下|算一下|平摊|分摊/u.test(prior);
}

export function stopDesktopIntent(input: string) {
  return explicitDesktopStop(input) ||
    /^(?:现在|接下来)?我来(?:接手|接管|操作)(?:吧|了)?[。！!]?$/u.test(input.replace(/^【语音转写】/u, '').replace(/\s+/gu, ''));
}

export function explicitDesktopStop(input: string) {
  const words = input.replace(/^【语音转写】/u, '').trim().replace(/\s+/gu, '');
  if (/^(?:(?:等等|等一下)[，,。…]*|请|先|现在|马上)*(?:别|不要|停下|停止|取消)(?:再|继续)?(?:点|点击|操作|输入|按|按下|控制)(?:了|吧)?[。！!]?$/u.test(words)) return true;
  return /^(?:请|帮我|先|立即|马上|现在|把)*(?:停止|暂停|结束|取消|停下|停掉|不要继续|别再)(?:操作(?:我的)?电脑|控制(?:我的)?电脑|电脑操作|桌面操作|前台操作|操作|控制鼠标|freefall)(?:了|吧)?[。！!]?$/iu
    .test(words);
}

/** Eligibility comes from the original user turn. The host still checks
 * desktop access and matches the requested action to the selected window. */
export function desktopIntent(input: string) {
  if (typedWithdrawal(input)) return false;
  if (input.length > 8000 || /[\r\n]/u.test(input)) return false;
  const text = input.replace(/^【语音转写】/u, '').normalize('NFKC').trim();
  const order = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (!order.trim() || typedNavigation(text) || stopDesktopIntent(text)) return false;
  // Some questions ask for a calculation or refer to an exact note.
  if (desktopFields(text)) return true;
  const goal = order.replace(/(?:[,。]?(?:先别发(?:送)?|别动前文|不要改(?:动)?原文))[。!]?$/u, '');
  if (!/不要|不用|不必|不许|请勿|先不|别|没有|并非|不想|不是让|没让|假设|假如|例如|比如|示例|如果|要是|可能|引用|转述|翻译|说过|(?:他|她|别人|文章|网页|文档|有人|用户)说|没说|说了|让我|要求我|以前|之前|昨天|刚才|教程|教我|能否|能不能|可以吗|要不要|如何|怎么|为什么|只问|仅问|只是|想知道|只想|建议|别人|叫我|以为|好像|不能|不得|禁止|已经|刚刚|取消|停止|暂停|我来接手|[“「『]/u.test(goal)) {
    if (desktopSplit(goal)) return true;
    const calculationOrder = goal.replace(/^(?:(?:嗯|好的?|现在|请|帮我|帮忙|麻烦|你|先|再|直接)[,，\s]*)+/u, '');
    const named = /^(?:在|用|到|打开|启动|使用|切到|切换到).{1,80}(?:算|乘|加|除|减|[+×÷*])|^(?:计算器|算术面板|calculator).{0,10}(?:算|计算|[\d零一二三四五六七八九十])/iu;
    const trailing = /^(?:给|买|订|有|共|一共)?[\d零一二两三四五六七八九十].{0,120}[,，]?(?:请|帮我)?用.{1,48}(?:算|核|计算)/u;
    if ((named.test(calculationOrder) || trailing.test(calculationOrder)) && desktopCalculation(text)) return true;
    if (/^(?:请|帮我|麻烦|你|再|先|把|将|在|给|用|到|接着).{0,90}(?:记到|记入|写到|写入|追加|接在|记在|补到|核对).{0,100}$/u.test(goal) &&
        /备忘录|便笺|便签|笔记|记事本|文稿|notes/iu.test(goal) && !/[?]|[吗呢][。!]?$|进度/u.test(goal)) return true;
  }
  if (typedQuestion(text) ||
      /[?？]|不要|不用|不必|不许|先不|请勿|别(?:再|帮|去|动|点|操作|打开|控制)|不(?:想|需要|要再)|不是让|没让|没说|并非|假设|比如|例如|解释|转述|翻译|引用|复述|(?:他|她|别人|文章|网页|文档|有人|用户|刚才)说|说过|这句话|什么意[思义]|是什么|能做什么|如何|怎么|进度|只问|仅问|仅供|草稿未|[“「『\x60]|^(?:["']|>|#)|\b(?:if|never|don't|do not|example|quote|explain|how to)\b/iu.test(order)) return false;
  if (/(?:别|不要|不得|无需|禁止|不应|并不|没必要|能不能|可不可以|可以吗|是否|要不要|能否|想知道|该不该|如果|假如|一旦|只有|万一|等到|要是|的话|否则|当.{0,30}时|可能|建议|示例|照着说|说了|表示|要求我|让我|提到|刚才|刚刚|以前|曾经|昨天|上次|转写|听写|听到|口述|教程|教我|步骤|方法|怎样|为何|请问|[吗呢嘛呀][。!！.]?$|\b(?:would|could|can|should|said|suppose|why|what|how|unless)\b)/iu.test(order)) return false;
  const start = order.trim().replace(/^(?:(?:嗯|好|好的|现在|请你|请|帮我|帮忙|麻烦你|麻烦|需要你|给我|你|先|再|直接)[,，\s]*)+/u, '');
  if (!/^(?:在|把|用|到|将|使用|操作|操控|控制|打开|切换到|切到|启动|查看|看看|检查|读取|查找|点击|双击|点按|按下|点一下|点开|点(?=\s*(?:数字|[\d零〇一二两三四五六七八九]))|向[上下左右]|滚动|拖动|移动|输入|键入|写入|追加|截取|截图|选中|放大|缩小|翻页|填写|调用|前台操作|freefall|[\p{L}\p{N} ._-]{1,32}(?:里|中|内)[,，\s]*(?:输入|点击|键入|滚动|追加)|(?:please\s+)?(?:open|launch|inspect|click|move|scroll|type|press|drag|use)\b)/iu.test(start)) return false;
  return /(?:操作|操控|控制|打开|切换到|切到|启动|查看|看看|检查|读取|查找|点击|双击|点按|按下|点一下|点开|点(?=\s*(?:数字|[\d零〇一二两三四五六七八九]))|向[上下左右]|滚动|滚轮|拖动|移到|输入|键入|追加|截[取图]|截图|识别|选中|放大|缩小|翻页|按键|填写|调用|用电脑|用鼠标|用键盘|前台操作|\b(?:open|launch|inspect|click|move|scroll|type|press|drag|use)\b)/iu.test(order);
}

/** A visual hint for a local draft only. Generic requests to read project
 * material and application-internal navigation are not desktop gestures. */
export function desktopDraft(text: string) {
  if (!text || text.length > 8000 || !desktopIntent(text)) return false;
  const order = text.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (desktopCalculation(text) || desktopSplit(text)) return true;
  if (/窗口|键盘|屏幕|电脑|鼠标|桌面|应用|前台|截[图取]|点击|点按|双击|右击|点一下|按下|拖动|输入|键入|填入|滚动|(?:里|中|内).{0,12}(?:写入|追加|填写)|\b(?:freefall|click|type|press|drag|scroll|launch|window|screenshot)\b/iu.test(order))
    return true;
  return /(?:打开|切换到|切到|启动|\bopen\s+)[\p{L}\p{N} _-]{2,48}[。.!！]?$/iu.test(order) &&
    !/文件|报告|项目|事项|资料|成果|原表|简报|交付|预览页|设置|对话|历史|任务|链接|文档/u.test(order);
}
