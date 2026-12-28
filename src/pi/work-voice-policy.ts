import { spokenTurn, voiceQuestion, voiceSensitive } from './personal-voice-contract';
import type { WorkVoiceScope } from './work-voice-contract';
import type { Session } from './shared';

/** Trusted IDs are allocated in WorkVoiceService. A forged ID can only
 * narrow a normal input. Neither text nor model output grants a capability. */
export type WorkVoiceKind = 'query' | 'adjust';
export function workVoiceKind(id?:string): WorkVoiceKind | undefined {
  const match = /^work-voice-(query-)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.exec(id ?? '');
  return match ? match[1] ? 'query' : 'adjust' : undefined;
}

const answerTools = new Set(['read','read_image','list','grep','read_batch']);
const changeTools = new Set(['write','edit','run_tests','run_shell','ask_user','update_plan']);
export function workVoiceToolAllowed(kind:WorkVoiceKind | undefined, name:string) {
  return !kind || answerTools.has(name) || (kind==='adjust' && changeTools.has(name));
}

export function workVoiceSession(s:(Session & {readFiles?:readonly string[]}) | undefined) {
  return !!s && s.kind==='chat' && !s.taskId && !s.managed && !s.takeover && !s.parentId &&
    !s.isChild && !s.detachedAssignment && !s.privateAssignmentHistory && !s.projectDiagnosis &&
    !s.archived && !s.readFiles && !s.delegationRoot && !s.goal && !s.quota &&
    (!s.workMode || s.workMode==='normal');
}

type Route = {kind:'query'|'review';text:string} | {kind:'locate';text:string;ambiguous:boolean}
  | {kind:'finish'|'mute'|'interrupt'|'discard'|'clarify'|'blocked'};

// A discussion of an interface element is distinct from using it. Mask
// only the noun in a control name, never a supplied value or an action verb.
export function protectedVoiceValue(text:string) {
  const value=text.normalize('NFKC');
  return /(?:密码|口令|验证码|密钥|私钥|令牌|密码串|银行卡|身份证|助记词|登录码|密码是|\b(?:api[\s_-]*key|access[\s_-]*token|pass(?:word|code)|secret|bearer|otp|pin\s*[:=])\b)|\b(?:sk|pk)[-_][\w-]{12,}|\b[\da-f]{32,}\b|(?:^|\D)\d{11,19}(?!\d)|^\s*\d{4,8}\s*[。.!]?$/iu.test(value);
}

function sensitiveAction(source:string) {
  if (protectedVoiceValue(source)) return true;
  const prose=source.replace(/(?:登录|授权|终端|发送|删除|上传|支付|购买)(?=页|框|控件|界面|组件|图标|按钮|弹窗|表单|样式|模块|面板|链接|入口|交互|流程|逻辑|文案|功能|提示)/gu,'');
  if (/控制(?:电脑|鼠标|键盘|桌面)|接管(?:电脑|桌面)|操控|点击|点一下|按下|按键|粘贴|向下滚动|切换窗口|允许本次|始终允许|自动批准|同意执行|(?:运行|执行|启动|调用|加载).{0,24}(?:脚本|程序|应用|命令)|(?:登录|退出).{0,8}(?:账户|账号)/u.test(source))
    return true;
  return voiceSensitive(prose.replace(/脚本(?=里|中|名|的|内容|结构|逻辑|文件|代码|路径|报错|为什么)/gu,''));
}

const indirect = /[?？“”「」『』"\u0000-\u001f]|^\s*>|举例|例如|比如|假设|如果|要是|据说|引用|原话|说过|提到过|(?:他|她|你|有人|别人|文档|材料|原文|同事|没)说|不是让|只是问|只想问|解释一下|请问|什么|哪个|哪一|如何|怎么|是否|能否|要不要|会不会|可不可以|能不能|可以不|行不行|对不对|(?:吗|呢|么)[。！!\s]*$|\b(?:if|what|why|which|when|how|would|could|don't|never|not)\b/iu;
const negative = /不应|不想|不要|不用|无需|不动|不改|不能|不想|别再|别改|先别|不必|不调整|不需要|不做|不要动|并非|没让|暂不|不准|请勿|不许|别动|别去|别把|别帮|不允许|取消|撤销|算了/u;
const action = /^(?:调整|修正|修改|改成|改为|改动|更改|修复|更新|缩小|扩大|移除|增加|新增|替换|重做|重写|重排|重新|优化|完善|补齐|补上|保留|做成|换成|改一下|改下|改|调大|调小|放大|缩短|加宽|处理|移动|挪动|修好|修|做|留)(?=.+)|^把.{1,100}(?:改|移|挪|换|调|修|放|加|保留|变|缩|扩)|^让.{1,80}(?:更|再|变|紧凑|对齐|居中)|^.{1,72}(?:改成|改为|换成|调整为).+|^(?:change|adjust|fix|update|replace|keep|revise|modify)\b/iu;
function intentSyntax(text:string) {
  // A literal after a replacement verb is data. A quotation standing
  // alone is never an instruction, even if its contents are imperative.
  return text.replace(/(改成|改为|换成|调整为|替换为|设为)\s*(?:「[^「」]{1,240}」|“[^“”]{1,240}”|"[^"]{1,240}")/gu,'$1内容');
}
function clearAdjustment(syntax:string) {
  // Spoken clauses often have no punctuation. A keep-unchanged constraint
  // ends at its predicate. The next affirmative clause still requires
  // explicit editing/confirmation, and the transcript itself is untouched.
  const clauses=syntax.replace(/(不动|不变|不改|原样|照旧)(?=.{0,8}(?:调整|修改|优化|更新|换成|重排|修正|改成))/gu,'$1,');
  return clauses.split(/[,，;；。!！]/u).some(clause=>{
    const text=clause.trim().replace(/^(?:(?:请|麻烦|帮我|这次|这版|接下来|现在|还是|先|优先|只|仅|再|就|需要)\s*)+|^please\s+/iu,'')
      .replace(/(?:吧|呀|啊)$/u,'').trim();
    if (/^(?:保留|留)/u.test(text) && (negative.test(syntax)||/原样|不变/u.test(text)))return false;
    const specific=/^[\p{Script=Han}A-Za-z0-9]{1,12}(?:调整|修改|优化|更新|重排|修正)(?=.{2,})/u.test(text) &&
      !/正在|已经|曾经|建议|说|考虑|想过|计划|不|没|别|是否|好像|可能|之前|完成|需要再|应该|说明/u.test(text);
    return !negative.test(text) && (action.test(text)||specific) &&
      !/(?:调整|改成|改为|改一下|那个|这个|这里|那里|改下|重新|然后|改|还要|以及|[、:：…])$/u.test(text);
  });
}
// A visual inspection can be magnified without granting an edit. Require
// an explicit inspection object or a pointing gesture, never a UI element.
function inspectZoom(text:string) {
  const phrase=text.replace(/^(?:请|麻烦|帮我|给我|先|把)+/u,'').replace(/(?:一下|一些|一点|看看|吧)+$/u,'');
  const match=phrase.match(/^(?:放大|展开|查看|打开|看看)(?:一下)?(.+)$/u) ?? phrase.match(/^(.+?)(?:放大|展开|打开)$/u);
  const object=match?.[1];
  if(!object)return;
  if(/^(?:这里|这儿|这块|这处|那里|那儿|那一处|这一处|当前位置|这个位置)$/u.test(object))return 'point';
  if(/^(?:本次|这次|这个|当前的?|问题|错误|检查|页面|手机|局部|对应的?)*(?:示意图?|预览图?|截图|预览局部|局部图)$/u.test(object))return 'preview';
}
const looking = /(?:定位|跳到|跳转|指给我|打开.{0,14}(?:源码|代码|行号|错误|那行|出错|这里|那里|预览|检查|第.{1,8}行)|(?:看|放大|显示|查看|展开|找到|找出|看看).{0,9}(?:源码|代码|行号|出错行|错误行|报错行|这一行|那一行|这里|那里|这个位置|这一处|第.{1,8}行))/u;
// A direct request to jump to the failure itself is also usable with a
// single validated source location. Competing destinations always ask.
const failureTarget=/(?:定位|跳转|跳到|移到|转到|找到)(?:到)?(?:这次|当前|本次|刚才的)?(?:出错|报错|错误|失败|异常)/u;
const competingTargets=/类型|分类|原因|日志|示意|预览|界面|页面|截图|区域|列表|哪个|还是|或者|分别|两处|几处|所有|全部/u;
const explicitLocation = /(?:出错|报错|错误|问题|对应|失败)(?:的)?(?:行|代码|位置)|行号|源码|源代码|第[〇零一二两三四五六七八九十百千万\d]+行|(?:显示|定位|打开|查看|看看|找出)(?:到|下|一下)?(?:这行|这一行|当前行|代码)/u;

/** Routing is advisory and only narrows action. An ordinary turn is
 * non-mutating regardless of recognition quality or ambiguity in the text. */
export function routeWorkVoice(raw:string,scope:WorkVoiceScope):Route {
  const source=raw.normalize('NFKC').trim();
  if (!source || source.length>5000) return {kind:'clarify'};
  const parsed=spokenTurn(source);
  const text=parsed.text.trim();
  if (parsed.finish) return {kind:'finish'};
  if (parsed.local==='mute'||parsed.local==='interrupt'||parsed.local==='discard') return {kind:parsed.local};
  if (sensitiveAction(source)) return {kind:'blocked'};
  const syntax=intentSyntax(text);
  const query=voiceQuestion(syntax.replace(/(?:先别|不用|不改)[^,;。]+[,;。]/gu,'')) ||
    indirect.test(syntax) || indirect.test(intentSyntax(source));
  // ASR may seal an unfinished fragment on silence. Keep the fragment
  // local even in a continuous call. A final withdrawal cancels the
  // current utterance only, never a previously submitted instruction.
  const tail=syntax.replace(/[。！!\s.]+$/u,'');
  if(!indirect.test(syntax) && /[,;。!]\s*(?:那|还是|先|就)*(?:算了|别改|不改|不用改|别发|不发|取消)(?:了|吧)*$/u.test(tail))
    return {kind:'discard'};
  if(!query && (/(?:把|改成|改为|调整为|替换成|换成|设为|然后|以及|还要|接着|还有|[、,:;])$/u.test(tail) ||
    /^(?:请|麻烦|帮我|这次|这版|先|只|仅|再|就|需要)*(?:修改|调整|替换|修正|改|把|给我)$/u.test(tail)))
    return {kind:'clarify'};
  const adjustment=!query && clearAdjustment(syntax);
  const compact=text.replace(/[\s，。,.!！]/gu,'');
  // Keep short answers to the visual disambiguation local. A selected
  // inspection and a matching, verified diagnostic are still required.
  if (!query && scope!=='steer' && /^(?:请)?(?:看|看看|查看)(?:代码|按钮|区域|示意图?)$/u.test(compact))
    return {kind:'locate',text,ambiguous:false};
  const zoom=inspectZoom(compact);
  if(zoom&&!query)return {kind:'locate',text,ambiguous:zoom==='point'};
  if (scope==='locate' || looking.test(compact)) {
    if (query || adjustment || !looking.test(compact) || /(?:并|顺便|然后|同时|再去|改掉|解决|执行|写入|删除|修好)/u.test(compact))
      return {kind:'clarify'};
    return {kind:'locate',text,ambiguous:competingTargets.test(compact)||!(explicitLocation.test(compact)||failureTarget.test(compact))};
  }
  if (adjustment) return {kind:'review',text};
  if (scope==='steer') return {kind:'clarify'};
  return {kind:'query',text};
}
