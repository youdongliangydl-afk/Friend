import { lstatSync } from 'node:fs';
import { basename } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { directoryEntries } from '../tools/workspace-directory';
import { quotedDocumentEdit } from './project-target';
import { safeReadTargetPath } from './shared';

// Personal has no workspace file tools. A selected directory is a delegation
// target, not permission to search a user's desktop through another app.
export function localFileAssignment(input: string, workspace?: string) {
  if (!input || input.length > 12000 ||
      /(?:^\s*(?:例如|假设|如果|上次|请问|引用|>|[“「])|问我|等我|先确认|需确认|不要执行|不执行|别动|不改|怎么|如何|[?？]|访达|键鼠|窗口|桌面|电脑操作|截屏|截图|打开|应用里|发给|邮件|微信|飞书|浏览器|网页|https?:\/\/|\b(?:mac|macos|finder|textedit|preview|numbers|app|browser)\b)/iu.test(input)) return false;
  if (/(?:不(?:要|用|必)|别|无需|先不)(?:再|另|新)?(?:建任务|启动|新建任务|派工|执行任务|创建会话)|任务列表|项目进展如何|现在进度|当前进度|待处理数量|定时提醒|日历|收件箱|联系人|群消息/u.test(input)) return false;
  // A user-selected project can contain material which was never mentioned
  // in a prior chat. Recognize the request to investigate / produce a file,
  // without guessing its name or reading the directory in Personal.
  const name = workspace && basename(workspace);
  const named = name && name.length > 1 && input.normalize('NFC').includes(name.normalize('NFC'));
  const here = /(?:此|本|当前|这个|已选)(?:项目|目录|文件夹|仓库)/u.test(input);
  const file = /\.[a-z][a-z0-9]{0,8}(?=$|[^\w])/iu.test(input);
  const action = /(?:核对|分析|整理|读取|写入|写到|写进|存到|另存|保存|制作|提取|更新|追加|编辑|修改|改完|改成|改为|汇总|生成|处理|输出|导出|修复|校验|对账|比较|计算|请看|找出|列出|推荐|文件保持原样|只读|依据|根据|对照|用[《「“"])/u;
  if (file && action.test(input)) return true;
  if (workspace && quotedDocumentEdit(input)) return true;
  if (!workspace || /(?:举例|示例|附件|我会提供|稍后提供|我发给你|粘贴|下方|消息里|如下|以下|下列|请先问|先征求|需要我确认)/u.test(input)) return false;
  if (here && /(?:存[在一成]|留一份|另存|放到|放在|输出|归档|交付|生成|写入|存放|查找|整理|找出)/u.test(input)) return true;
  const refersToRecords = /(?:依据|参考|根据|按照?|查看|查阅|看下|看看|查下|核对|整理|翻一下|查一下)[^。！？\n]{1,32}(?:里|中|内|记录|说明|资料|文档|清单|台账|明细|数据表|名单|登记|原件)/u;
  const wantsResult = /(?:直接(?:在这里|在这|在对话里)?(?:回|答|给|告诉|说)|回我|回复|告诉我|不用(?:新建|修改|生成|写)(?:或修改)?文件|保持原样|存一份|另存|交一份|输出|汇总|生成|保存为|写成)/u;
  if (refersToRecords.test(input) && wantsResult.test(input)) return true;
  if ((named || here) && !/(?:创建清单|生成清单)/u.test(input)) {
    // Allow project-specific modifiers ("按九月渠道流水明细") without
    // treating a request to produce a new document as a reference to one.
    const subject = /(?:按|根据|查阅|对照|核对|使用|参考|读取|依据|结合|用)[^，,。；;！\n]{0,26}?(?:清单|台账|登记表|表格|名单|排班表|回执|记录|资料|明细|流水|流程|文档|数据表|报表|原始数据|文件)/u;
    const location = /(?:清单|台账|登记表|表格|名单|排班表|回执|记录|明细|文档|数据表|流水|报表|文件)(?:里|中|内)/u;
    if (subject.test(input) || location.test(input)) return true;
  }
  return false;
}

const fileQuotes = /「[^」\r\n]*」|『[^』\r\n]*』|《[^》\r\n]*》|“[^”\r\n]*”|‘[^’\r\n]*’|"[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`/gu;

/** Detect a presentation wrapper so the caller can reject the parameter without changing the path. */
export function hasOutputPathWrapper(path: string, input: string): boolean {
  if (path.match(fileQuotes)?.[0] !== path) return false;
  if (/(?:文件名|路径)[^，,。；;\r\n]{0,16}(?:包含|带有?|包括|保留|算上)[^，,。；;\r\n]{0,8}(?:书名号|引号)/u.test(input)) return false;
  return ![...input.matchAll(fileQuotes)].some(([quoted]) => quoted.slice(1, -1) === path);
}

const uncertainRequest = /(?:[?？]|仅供参考|参考示例|举例|例如|比如|假设|假如|如果|(?:^|[\s，,。；;])若|等我|待确认|如何|怎么|是否|要不要|什么文件|下次|下一轮|或者|或是|二选一|任选|原话|(?:旧|历史)(?:要求|指令)|(?:上次|之前|刚才)(?:说|要求|已)|引用|引述|\b(?:if|for example|previously)\b)/iu;
const requestLead = /^(?:(?:请(?:你|帮我)?|麻烦(?:你|帮我)?|帮我|本轮|这次|现在|先|再|然后|接着|并且?|please\b)\s*|在[^，,。！？;\r\n]{0,40}(?:项目|仓库|目录|工作区)(?:里|中|内)?\s*)+/iu;
const readOnlyRequest = /^(?:(?:保持|全程|以|只能|只允许)?只读(?:$|\s|方式|模式|访问|查看|核对|检查|读取|原始资料)|read[- ]only\b)/iu;
const noFileWrite = /^(?:不要|不得|不必|无需|不用|不许|不允许|禁止|别|勿|暂不|不需要|不(?=写|改|修改|落盘))\s*(?:落盘|(?:写(?:入|进|到|回)?|改(?:动)?|修改|创建|新建|生成|保存|另存|输出)(?:或(?:修改|新建|保存))?\s*(?:(?:任何|现有|项目|源|原有|原始)\s*)?(?:文件|目录|磁盘|代码|文档|原件))|^(?:do not|don't)\s+(?:write|modify|create|save)\s+(?:(?:any|project)\s+)?files?\b/iu;
const chatReplyRequest = /^(?:(?:结果|结论|答案)\s*)?(?:(?:只|仅|直接)(?:需要|需|要)?\s*(?:在(?:聊天|对话|这里|这儿|此处)(?:里|中|内)?\s*(?:回|答|说|给|列|贴|告诉)|回复|回答|回我|答复)|(?:直接\s*)?(?:回|回复|答复|贴|列)(?:在|到)(?:这里|这儿|对话里|聊天里)|(?:only\s+reply|reply\s+only)\b)/iu;
const chatAnswerSuffices = /^(?:(?:结果|结论|答案)\s*)?在(?:聊天|对话|这里|这儿|此处)(?:里|中|内)?\s*(?:回复|回答|回我|答复|告诉我|给我|列出|说)[\s\S]*(?:即可|就行|就好|就可以)(?:了)?$/u;
// A short chat acknowledgement can coexist with a requested file. Do not
// infer read-only from that acknowledgement, or infer a write permission.
const possibleFileWork = /(?:写入|写到|写成|写进|写回|保存|另存|存成|存为|存到|存回|生成|导出|输出到|新建|创建|制作|编辑|更新|修改|追加|落盘|文件名|文件路径)/u;
const fileSuffix = /\.[a-z][a-z0-9]{0,11}$/iu;
const fileTarget = /(?:\uFFFC|\.[a-z][a-z0-9]{0,11}(?![a-z0-9_.-])|(?:文件|文档|代码|目录|磁盘|原处)(?:$|\s|在|里|中|内|下|的|\uFFFD)|\b(?:file|document|project root)\s*$)/iu;
const directWrite = /^(?:直接\s*)?(?:写到|写入|写进|写成|写回|保存|另存|存到|存回|存为|输出到|导出到|新建|创建|生成|编辑|修改|更新|追加|(?:save|write)\s+(?:(?:as|to)\s+)?|(?:create|edit|update)\s+)(?!\s*[了过的])\s*(.+)$/iu;
const writeResult = /^(?:(?:把|将).+?|(?:整理|汇总|制作|处理|核对).+?(?:并且?|然后|再))\s*(?:写到|写进|写入|写成|写回|另存(?:为|到)|保存(?:为|到|成)|存到|存回|存为|输出到|导出到)\s*(.+)$/u;

/** Extract a delivery restriction or an affirmative file instruction from authored text.
 * The caller still verifies the task, the consumed entry, and execution authority. */
export function projectReplyMode(input: string): 'reply' | 'files' | undefined {
  if (!input || input.length > 12000) return;
  const prose = input
    .replace(/```[\s\S]*?(?:```|$)|^[ \t]*>.*$/gmu, ' ')
    .replace(fileQuotes, quoted => fileSuffix.test(quoted.slice(1, -1)) ? '\uFFFC' : '\uFFFD');
  if (uncertainRequest.test(prose)) return;
  let reply = false;
  let chatOnly = false;
  let files = false;
  for (const part of prose.split(/[，,。!！；;\r\n]|\.(?=\s|$)/u)) {
    const clause = part.trim().replace(requestLead, '');
    if (/^(?:正文|内容|原文|材料)(?:为|是|如下|[:：])/u.test(clause)) break;
    reply ||= readOnlyRequest.test(clause) || noFileWrite.test(clause) || chatReplyRequest.test(clause);
    chatOnly ||= chatAnswerSuffices.test(clause);
    const target = (directWrite.exec(clause) ?? writeResult.exec(clause))?.[1];
    files ||= /^(?:直接\s*)?落盘(?:保存)?$/u.test(clause) || (!!target && fileTarget.test(target));
  }
  if (reply !== files) return reply ? 'reply' : 'files';
  if (!files && chatOnly && !possibleFileWork.test(prose)) return 'reply';
}

// A narrow fallback for an existing document when the user explicitly names
// the edit target but no outputPaths were supplied. Never grant write access,
// search by basename, or use a path mentioned only by the model.
export function namedDocumentEdit(input: string): string | undefined {
  if (!input || input.length > 12000 || uncertainRequest.test(input) || projectReplyMode(input)==='reply' ||
      /(?:只读|禁止修改|不要改|不得修改|不改原|另存|替代稿|示例|附件|重命名|移动|删除|\x60{3}|^\s*>)/imu.test(input)) return;
  for (const part of input.split(/[，,。!！；;\r\n]|\.(?=\s|$)/u)) {
    const clause=part.trim().replace(/^(?:但(?:是)?|but\b)\s*/iu,'').replace(requestLead,'');
    if (readOnlyRequest.test(clause) || noFileWrite.test(clause) ||
        /^(?:原件|原稿|原文|原文件)?(?:先|暂时)?(?:别|勿|不要|禁止|不得|不许)(?:改|修改|编辑|更新|写)/u.test(clause)) return;
  }
  const source = input.normalize('NFC').trim().replace(requestLead, '');
  const verb = /^(?:(?:直接|就地|原地)?(?:编辑|修改|更新|修订|改写)|(?:edit|update|modify)\s+)\s*/iu.exec(source);
  const tail = source.slice(verb?.[0].length ?? 0);
  const quoted = tail.match(fileQuotes)?.[0];
  const literal = quoted && tail.startsWith(quoted) ? quoted :
    /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:txt|text|md|markdown|csv|tsv|json|jsonl|xlsx|pdf)(?=$|[\s，。；,;])/iu.exec(tail)?.[0];
  if (!literal) return;
  const path = literal === quoted ? literal.slice(1,-1) : literal;
  const rest = tail.slice(literal.length).trimStart();
  if (!verb && !/^(?:请|帮我)?(?:直接|就地|原地)?(?:改|修改|编辑|更新|修订)(?:原件|原文|原稿|原文件)/u.test(rest)) return;
  if (verb && /^(?:的?(?:副本|拷贝|备份|复制)|copy\b)/iu.test(rest)) return;
  if (!safeReadTargetPath(path) || path.length>512 ||
      !/\.(?:txt|text|md|markdown|csv|tsv|json|jsonl|xlsx|pdf)$/iu.test(path) ||
      path.includes('\\') || path.split('/').some(p=>!p || p.startsWith('.') || p==='node_modules')) return;
  return path;
}

// Without a word boundary a Chinese location or a second filename can be
// captured as part of the input. Let Work resolve such prose in context.
const uncertainSourceName = /(?:项目|目录|文件夹|仓库|工作区)(?:里|中|内|下)的|\.[a-z][a-z0-9]{0,11}(?:里|中|内|的|按|生成|整理|写|做|统计|汇总|提取|分析)/iu;

/** Labels for completed read receipts only. A receipt label cannot start a task,
 * request a file, grant access, or satisfy any new review requirement. */
export function mentionedReadReceipts(input: string, goal: string, outputs: readonly string[] = []) {
  if (!input || input.length > 12000 ||
      /(?:若|如果|假如|例如|比如|示例|引用|可选|没有就|可以用|替代|任选|```|^\s*>)/mu.test(input)) return [];
  const names = new Set<string>();
  for (const part of input.split(/[，,。;；！\n]/u)) {
    if (!/(?:读取|读全|读完|查阅|核对)/u.test(part) || /(?:不|勿|别|无需|禁止|避免|取消)/u.test(part)) continue;
    const clause = part.replace(/(?:读全|读完|查阅)/gu,'读取');
    for (const path of requestedSourceFiles(clause,goal,outputs)) {
      if (part.normalize('NFC').includes(path)) names.add(path);
    }
    if (names.size >= 8) break;
  }
  return [...names].slice(0,8).sort();
}

// Restrict automatic checks to a required, named project input. A quoted
// example, an output, an optional fallback or a path inferred by the model
// must not generate a question or give access to another directory.
export function requestedSourceFiles(input: string, goal: string, outputs: readonly string[] = []) {
  if (input.length>12000) return [];
  // A ban on execution or networking is not a fallback for a named local input.
  // Ignore only a complete, standalone tool restriction, never a filename or quoted clause.
  const source = input.normalize('NFC').replace(
    /(^|[，,。；;！\n])\s*(?:不必|无需|不用|不要用|别用)\s*(?:命令行|终端|命令|网络|联网|外发)(?:\s*(?:、|或|和|与)\s*(?:命令行|终端|命令|网络|联网|外发))*\s*(?=$|[，,。；;！\n])/gu,
    '$1',
  );
  if (!source || source.length > 12000 ||
      /(?:若|如果|假如|假设|例如|比如|示例|引用|附件|可选|不必|无需|不用|不要用|别用|不存在|找不到|缺少时|有就|没有就|可以用|替代|任选|重命名|移动|删除|备份|创建|新建|```|^\s*>)/mu.test(source)) return [];
  const required = new Set<string>();
  const normalizedGoal = goal.normalize('NFC');
  const names = /(?:把|将|根据|依据|基于|读取|核对|分析|整理|处理|使用|对照|从|项目(?:里|中|内)的|按同目录下|改用)\s*[《「“'"`]?((?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,78}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,118}\.(?:csv|tsv|json|jsonl|xlsx|md|txt|docx|pdf))[》」”'"`]?(?=$|[\s,，。；、]|里|中|内|的|按|生成|整理|写|做|统计|汇总|提取|分析)/giu;
  for (const match of source.matchAll(names)) {
    // In compact prose, "将结果保存到统计.txt" can look like one long
    // basename. Never request the write clause as another input. Preserve
    // quoted literal names and filenames directly following a read verb.
    const quoted = match[0].match(fileQuotes)?.[0];
    if (!quoted && /^(?:把|将)/u.test(match[0]) &&
        /(?:写入|写到|写进|写回|写成|另存[为到]|保存[为到成至]|存[到为回]|输出[至到]|导出[至到为]).+\./u.test(match[1])) continue;
    const name = quoted ? match[1] :
      match[1].replace(/^(?:本|当前|此|这个)项目(?:根目录)?(?:里|中|内)?的/u,'');
    if (uncertainSourceName.test(name) && quoted?.slice(1,-1) !== name) continue;
    if (!safeReadTargetPath(name) || !normalizedGoal.includes(name) || name.split('/').some(p=>p.toLowerCase()==='node_modules') ||
        outputs.some((out)=>out.normalize('NFC') === name) ||
        /(?:写到|写入|输出到|保存到|放到|生成到)[^，,。]{0,120}$/u.test(source.slice(0,match.index)) ||
        /(?:不要|禁止|避免|不得|不用|取消|不再|不|别|无需|仅举例|[“「"`])\s*$/u.test(source.slice(0, match.index))) continue;
    required.add(name);
  }
  return [...required].slice(0,8).sort();
}

// A compact Chinese verb can absorb the first character of a filename.
// Repeating the same unsegmented phrase in a tool goal is not independent
// evidence for a shorter suffix. Ask before creating a destination or a wait.
export function ambiguousPersonalSource(input: string, goal: string, outputs: readonly string[]) {
  const source = input.normalize('NFC');
  const target = goal.normalize('NFC');
  const literal = (text: string, name: string) => {
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
      if ((!at || !/[\p{L}\p{N}_.\/-]/u.test(text[at-1])) &&
          !/^[\w.\/-]/u.test(text.slice(at+name.length))) return true;
    }
    return false;
  };
  return requestedSourceFiles(source,source,outputs).some(name => {
    if (!target.includes(name)) return false;
    const marked = literal(source,name);
    if (!marked && /^\p{Script=Han}/u.test(name) && !literal(target,name)) {
      // The complete two-character read verb is followed by a repeated
      // character starting the same parsed path in both independent clauses.
      // A single shared glyph (e.g. 读取样记录) remains ambiguous.
      const repeated = (s: string) => ['读取','核对','分析','整理','处理','使用','对照','根据','依据','基于']
        .some(verb => verb.endsWith(name[0]) && s.includes(verb + name));
      if (!repeated(source) || !repeated(target)) return true;
    }
    // An explicit different path ending in the same basename is not the source.
    return !literal(target,name) && !requestedSourceFiles(target,target,outputs).includes(name);
  });
}

/** Metadata only. Never follow a link or read bytes while displaying a decision. */
export function unavailableSources(workspace: string, required: readonly string[]) {
  const files = new WorkspaceFiles(workspace,{canonicalRoot:true});
  return required.filter((name) => {
    if (!safeReadTargetPath(name) || name.includes('\\') || name.split('/').some(p=>!p||p.startsWith('.'))) return true;
    try {
      const stat = lstatSync(files.target(name));
      return !stat.isFile() || stat.nlink !== 1;
    } catch {
      return true;
    }
  });
}

/** Resolve bare, missing names by metadata within the authorized project.
 * Keep any ambiguous or incomplete search with Work, which can disambiguate
 * using the actual assignment. Neither case proves the source is missing. */
export async function locateProjectInputs(
  workspace: string, sources: string[], check: () => void, signal: AbortSignal,
): Promise<string[]> {
  const missing = new Set(unavailableSources(workspace, sources).filter(name => !name.includes('/')));
  if (!missing.size) return sources;
  const {found,complete} = await projectInputCandidates(workspace, missing, check, signal);
  return sources.flatMap((source) => {
    if (!missing.has(source) || !unavailableSources(workspace,[source]).length) return [source];
    const paths = found.get(source);
    return !complete || (paths && paths.length !== 1) ? [] : paths ?? [source];
  });
}

/** Bounded metadata scan under the original grant. Never choose by traversal order. */
export async function projectInputCandidates(
  workspace: string, names: ReadonlySet<string>, check: () => void, signal: AbortSignal,
) {
  const found = new Map<string, string[]>();
  const queue = [''];
  let budget = 4096;
  let complete = true;
  for (let i = 0; i < queue.length; i++) {
    signal.throwIfAborted();
    check();
    if (i >= 128 || budget <= 0) { complete = false; break; }
    let batch;
    try {
      batch = await directoryEntries(workspace, queue[i], {maxEntries:budget, signal});
    } catch {
      signal.throwIfAborted();
      complete = false;
      break;
    }
    check();
    budget -= batch.scanned;
    if (batch.truncated) { complete = false; break; }
    for (const item of batch.entries) {
      if (item.name.startsWith('.') || !safeReadTargetPath(item.path)) continue;
      if (item.kind === 'directory') { queue.push(item.path); continue; }
      const name = item.name.normalize('NFC');
      if (names.has(name) && !unavailableSources(workspace,[item.path]).length)
        found.set(name,[...(found.get(name) ?? []), item.path]);
    }
  }
  return {found,complete};
}
