import { desktopCalculation } from './freefall-plan';

type Path = { account?: string; folder?: string; title: string };
export type DialogueNote = Path & { action: 'check' | 'append'; text: string; app?: string };
export type NoteProgress = {
  request: string; target: DialogueNote;
  state: 'choose' | 'unknown' | 'observed' | 'rejected';
  candidates?: Required<Path>[];
};

function field(s: unknown): s is string {
  return typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 120 &&
    !/[\p{Cc}\p{Cf}<>《》「」“”"\\/]/u.test(s);
}

function candidate(value: unknown, target: DialogueNote): value is Required<Path> {
  if (!value || typeof value !== 'object') return false;
  const { account, folder, title } = value as Path;
  return field(account) && field(folder) && field(title) &&
    (!target.account || target.account === account) && (!target.folder || target.folder === folder) &&
    (target.title === title || (!target.folder && target.title === folder + title));
}

export function readNoteProgress(request: string, target: DialogueNote, result: unknown): NoteProgress {
  const data = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  if (!target.title && field(data.noteTitle)) target = { ...target, title: data.noteTitle };
  if (data.state === 'choose' && Array.isArray(data.candidates) && data.candidates.length <= 30) {
    const candidates = data.candidates.filter(c => candidate(c, target))
      .map(({ account, folder, title }) => ({ account, folder, title }));
    if (candidates.length) return { request, target, state: 'choose', candidates };
  }
  const state = data.state === 'observed' && data.verified === true && data.ok === true ? 'observed' :
    target.action === 'append' && ['changed', 'notFound', 'rejected'].includes(String(data.state)) ? 'rejected' : 'unknown';
  return { request, target, state };
}

const unquote = (s: string) => s.trim().replace(/^(?:《([^》]+)》|「([^」]+)」|“([^”]+)”|"([^"]+)")$/u,
  (_, a, b, c, d) => a ?? b ?? c ?? d);
const accountName = (s: string) => s.replace(/^(?:本机|本地|我的[ ]?Mac|On My Mac)$/iu, '我的Mac').toLowerCase();

function selected(input: string, previous: NoteProgress) {
  const choice = input.replace(/^(?:请|帮我|就|选择|选|用|写到|写入|记到|是|要)+/u, '').replace(/(?:的?那(?:一)?份|的|里|吧|[。!.])+$/u, '');
  const selected = previous.candidates?.filter(p =>
    accountName(unquote(choice)) === accountName(p.account) || unquote(choice) === p.folder ||
    [p.account, p.folder, p.title].join('') === choice.replace(/[→/「」《》“” ]/gu, ''));
  if (selected?.length !== 1) return;
  return { ...previous.target, ...selected[0], action: 'append' as const };
}

function destination(raw: string): Path & { app?: string } | undefined {
  const path = raw.trim().replace(/(?:里面|里|中|末尾|后面|后|[。!.])+$/u, '');
  const current = /^(?:当前(?:的|这份)?|这份|这张|这个)(便笺|便签)$/u.exec(path);
  if (current) return { app: current[1], title: '' };
  const app = path.match(/^(备忘录|便笺|便签|文本编辑|TextEdit|Notes|Stickies)(?:里|中)?的?([《「“"].+)$/iu);
  if (app && field(unquote(app[2]))) return { app: app[1], title: unquote(app[2]) };
  const source = path.replace(/^备忘录(?:中|里|应用中)(?:的)?/u, '');
  const parts = source.split(/[→/]/u.test(source) ? /[→/]/u : /的(?=[《「“"]|[^的]+(?:笔记|备忘录)$)/u).map(unquote);
  if (!parts.every(field) || parts.length > 3) return;
  const title = parts.at(-1)!;
  if (/^(?:这份|那个|那份|当前的?)?(?:笔记|备忘录|便笺|便签|文件|文稿)$/u.test(title)) return;
  if (parts.length === 1) return { title };
  if (parts.length === 2) return { folder: parts[0], title };
  return { account: parts[0], folder: parts[1], title };
}

/** No note body or path comes from the model. Candidate paths are untrusted
 * until the owner disambiguates one of the original lookup results. */
export function resolveNote(input: string, content?: string, previous?: NoteProgress, divisor?: number): DialogueNote | undefined {
  if (/停止|取消|算了|不记|不写|不追加|别(?:再)?(?:记|写|追加)|不用(?:再)?(?:记|写|追加)|不要(?:再)?(?:记|写|追加)/u.test(input)) return;
  const command = input.replace(/\s*[,。;]\s*(?:再|然后|接着|顺便)?(?:给|替|为|帮|拟|起草|草拟|只拟|先别发|不要发|别动前文).{0,100}$/u, '').trim();
  if (!command || /不(?:要|必|用|许|准|是)|别|取消|停止|没让|假如|如果|比如|举例|他[们]?说|她说|引用|解释|怎么|能否|是否|吗|[?;\r\n]|删除|覆盖|替换|转发|发送|授权|登录|密码|支付/u.test(command)) return;
  if (previous?.state === 'choose' && previous.target.text === content) {
    const path = selected(command, previous);
    if (path) return path;
  }
  if (previous?.target.title && previous.state !== 'rejected' && /^(?:请|帮我|先)?(?:再来一次|再试(?:一次)?|重新核对|再核对一下|核对(?:一下)?(?:原|刚才的)?(?:笔记|备忘录)(?:末尾)?|检查(?:一下)?(?:是否)?写入了?)(?:吧)?[。!.]?$/u.test(command))
    return { ...previous.target, action: 'check' };
  if (!content) return;
  const split = /^(?:请|帮我|把|将)*(?:总额|总数|总计|总金额)(?:和|与|及)([零〇一二两三四五六七八九十百千\d]+(?:个人|人|组|队))(?:各自|各|分别)?(?:出多少|出多少钱|分摊额|的金额)(?:都|一起)?(?:接在|记到|写入|追加到)(.{1,260})$/u.exec(command);
  if (split && (!divisor || desktopCalculation('那' + split[1] + '均分', 1)?.right !== divisor)) return;
  const implied = /^(?:请|帮我|再)*(?:记到|记在|记入|追加到)([^,]{1,100}(?:备忘录|笔记)[里中。!.]*)$/u.exec(command);
  const match = split ? [command, split[2]] : implied ?? /^(?:帮我|请|麻烦你|请你|麻烦|把|将|再)*(?:(?:刚才|上面|这次)的?)?(?:这|那)?(?:两|2)个?(?:数(?:字|值)?|金额|结果|款项|项金额)(?:都|一起)?(?:记到|记入|记进|记在|写到|写进|写入|追加到|添加到|接在|存到)(.{1,260})$/u.exec(command)
    ?? /^(?:请|帮我|把|将)*(?:总(?:额|数|计|金额))(?:和|及|与)(?:每(?:组|队|人|份)(?:的)?(?:金额|数|分摊)?)(?:都|一起)?(?:记到|写入|追加到|添加到|接在)(.{1,260})$/u.exec(command);
  if (!match || !/备忘录|笔记|便笺|便签|文本编辑|TextEdit|Notes|Stickies/iu.test(match[1])) return;
  const path = destination(match[1]);
  if (!path) return;
  const notes = !path.app || /^(?:备忘录|Notes)$/iu.test(path.app);
  const lookup = notes && (!path.account || !path.folder);
  const retry = previous && previous.state !== 'rejected' && previous.target.text === content &&
    previous.target.title === path.title && previous.target.app === path.app && previous.target.account === path.account &&
    previous.target.folder === path.folder;
  if (retry && !path.title) return;
  return { ...path, text: content, action: lookup || retry ? 'check' : 'append' };
}
