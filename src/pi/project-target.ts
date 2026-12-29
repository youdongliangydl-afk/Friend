import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MatterMaterial, MatterScope } from './matter-store';
import type { Action } from './shared';
import type { PersonalDecisionRegistration } from './personal-decision-service';

/** Compare canonical location and directory identity, including after a restart. */
export interface ProjectCertificate {
  path: string;
  device: string;
  inode: string;
}

export function projectCertificate(path: string): ProjectCertificate | undefined {
  if (!isAbsolute(path) || path.length > 4096 || /[\x00-\x1f\x7f]/u.test(path)) return;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isDirectory() || realpathSync.native(path) !== path) return;
    const after = lstatSync(path, { bigint: true });
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) return;
    return { path, device: String(after.dev), inode: String(after.ino) };
  } catch {
    return undefined;
  }
}

export function projectDirectoryCurrent(certificate: ProjectCertificate): boolean {
  const current = projectCertificate(certificate.path);
  return current?.device === certificate.device && current?.inode === certificate.inode;
}

export interface ProjectAccess {
  candidates(ownerId: string): string[];
  permitted(ownerId: string, path: string): boolean;
}

export type ProjectCandidate = ProjectCertificate & { source: 'matter' | 'default' | 'collaboration' };
type Send = Extract<Action, { type: 'send' }>;

export type ProjectReply = { question: string; answer: string };
export type ProjectQuestionBlocker = 'source' | 'operation' | 'busy' | 'work' | 'record';

export type ProjectClarification = {
  requestId: string;
  entryId: string;
  questionId: string;
  callId?: string;
  title: string;
  options?: string[];
  /** Null is an explicitly temporary question. Never infer a project from a missing checkpoint. */
  target: ProjectCandidate | null;
  followupId: string;
  readOnly: boolean;
  blocker?: ProjectQuestionBlocker;
  previous?: ProjectReply[];
  receipt?: { answerHash?: string };
};

export interface ProjectRequest {
  ownerId: string;
  requestId: string;
  inputDigest: string;
  /** A chat message can discuss an earlier decision without superseding it. */
  conversation?: true;
  /** Context narrows action selection only. Never grants project access. */
  referenceMatterId?: string;
  /** A question about one-turn material confers no execution authority. No excerpt or token is retained. */
  referenceInquiry?: true;
  voice?:true;
  voiceClosing?:boolean;
  chatQuestion?: Pick<import('./shared').Pending, 'id' | 'title' | 'detail' | 'options'>;
  status: 'ready' | 'pending' | 'committing' | 'cancelled';
  target?: string;
  matterId?: string;
  candidates: ProjectCandidate[];
  selected?: ProjectCandidate;
  defaultPath?: string;
  matterProjects?: string[];
  revoked?: string[];
  /** A panel reply narrowed the format for this request only. */
  templateDeclined?: true;
  /** A clarification answered without a project may not redirect a new delegation to an old matter. */
  temporaryPanel?: true;
  held?:
    | { kind: 'input'; input: Send; scope?: MatterScope; attachments?: MatterMaterial[]; creationDispatch: boolean }
    | { kind: 'tool'; calls: { name: string; args: Record<string, unknown>; receiptId?: string }[]; authored: string };
}

// Structural subset used by the router. The Personal board owns tokens and concurrency.
export interface ProjectDecisionRegistration extends PersonalDecisionRegistration {
  allowReject: boolean;
}

export interface ProjectDecisionPublisher {
  publish(registration: ProjectDecisionRegistration): unknown;
}

export class ProjectRequests {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS pi_project_requests (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_project_requests_owner_status ON pi_project_requests(owner,status);
    CREATE TABLE IF NOT EXISTS pi_project_clarifications(
      owner TEXT PRIMARY KEY, question TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_project_resumptions(
      owner TEXT NOT NULL, request TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(owner,request)
    ) STRICT;`);
  }

  // A foreground Personal runner has at most one outstanding clarification.
  // Don't copy the original input. Keep earlier panel facts only while a later
  // question is suspended. An unconfirmed live answer needs just a fingerprint.
  suspend(owner: string, question: ProjectClarification) {
    this.db.prepare('INSERT OR REPLACE INTO pi_project_clarifications VALUES(?,?,?)')
      .run(owner,question.questionId,JSON.stringify(question));
  }
  suspended(owner: string): ProjectClarification | undefined {
    const row = this.db.prepare('SELECT data FROM pi_project_clarifications WHERE owner=?').get(owner);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  dismiss(owner: string, questionId: string) {
    this.db.prepare('DELETE FROM pi_project_clarifications WHERE owner=? AND question=?').run(owner,questionId);
  }
  discardUnadmitted(owner: string, requestId: string) {
    // Startup only. A crash can leave the link and project row written just
    // before the host committed the command. Delete the link last for re-entry.
    if (!this.db.prepare('SELECT 1 FROM pi_project_resumptions WHERE owner=? AND request=?')
      .get(owner,requestId)) return;
    this.remove(owner, requestId);
    this.unlinkResumption(owner, requestId);
  }
  linkResumption(owner: string, requestId: string, entryId: string) {
    this.db.prepare('INSERT INTO pi_project_resumptions VALUES(?,?,?)').run(owner,requestId,entryId);
  }
  unlinkResumption(owner: string, requestId: string) {
    this.db.prepare('DELETE FROM pi_project_resumptions WHERE owner=? AND request=?').run(owner,requestId);
  }
  resumed(owner: string) {
    return new Map(this.db.prepare('SELECT request,entry FROM pi_project_resumptions WHERE owner=?')
      .all(owner).map(row => [String(row.request),String(row.entry)] as const));
  }

  get(owner: string, id: string): ProjectRequest | undefined {
    const row = this.db.prepare('SELECT data FROM pi_project_requests WHERE id=? AND owner=?').get(id, owner);
    return row && (JSON.parse(String(row.data)) as ProjectRequest);
  }

  put(request: ProjectRequest) {
    const result = this.db.prepare(`INSERT INTO pi_project_requests VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data WHERE owner=excluded.owner`)
      .run(request.requestId, request.ownerId, request.status, JSON.stringify(request));
    if (result.changes !== 1) throw Error('项目交办编号已被其他助理使用。');
  }

  remove(owner: string, id: string) {
    this.db.prepare('DELETE FROM pi_project_requests WHERE id=? AND owner=?').run(id, owner);
  }

  chatQuestions(owner: string): ProjectRequest[] {
    return this.db.prepare("SELECT data FROM pi_project_requests WHERE owner=? AND status='ready' AND json_extract(data,'$.chatQuestion') IS NOT NULL")
      .all(owner).map(row => JSON.parse(String(row.data)) as ProjectRequest);
  }

  pending(owner: string): ProjectRequest[] {
    return this.db.prepare("SELECT data FROM pi_project_requests WHERE owner=? AND status IN ('pending','committing')")
      .all(owner).map((row) => JSON.parse(String(row.data)) as ProjectRequest);
  }

  latest(owner: string, id: string): boolean {
    // Ordinary chat is independent of a pending choice, including in the same matter.
    return !!this.db.prepare(`SELECT 1 FROM pi_project_requests AS original
      WHERE original.owner=? AND original.id=? AND NOT EXISTS (
        SELECT 1 FROM pi_project_requests AS later
        WHERE later.owner=original.owner AND later.rowid>original.rowid
          AND NOT (original.status IN ('pending','committing') AND
                   COALESCE(json_extract(later.data,'$.conversation'),0)=1)
          AND COALESCE(json_extract(later.data,'$.matterId')=json_extract(original.data,'$.matterId'), 1)
      )`).get(owner,id);
  }

  /** Stop only a live, uncommitted selection belonging to this particular reply.
   * A ready request can already own independent work, even when no path was selected. */
  stopReply(owner: string, requestId: string) {
    const request = this.get(owner, requestId);
    if (request?.status === 'pending')
      this.put({ ...request, status: 'cancelled', held: undefined });
  }

  cancel(owner: string, path?: string, replacement?: ProjectRequest, source?: ProjectCandidate['source'],
    matterId?: string) {
    const requests = path
      ? this.db.prepare("SELECT data FROM pi_project_requests WHERE owner=? AND status<>'cancelled'")
          .all(owner).map((row) => JSON.parse(String(row.data)) as ProjectRequest)
      : this.pending(owner);
    for (const request of requests) {
      if (matterId !== undefined && request.matterId !== matterId) continue;
      if (!path && replacement && (replacement.conversation || request.requestId === replacement.requestId ||
          (request.matterId && replacement.matterId && request.matterId !== replacement.matterId))) continue;
      if (path) {
        if (source && !request.candidates.some((entry) => entry.path === path && entry.source === source)) continue;
        if (source && request.selected?.path === path && request.selected.source !== source) continue;
        if (request.status === 'ready' && !request.selected) {
          // Even if the original turn did not select a project, its late task_create
          // cannot acquire a fresh certificate from an old filed matter after revocation.
          this.put({ ...request, revoked: [...new Set([...(request.revoked ?? []),path])],
            candidates: request.candidates.filter((entry) => entry.path !== path) });
          continue;
        }
        if (request.selected?.path !== path && (request.status === 'ready' || !request.candidates.some((entry) => entry.path === path)))
          continue;
      }
      this.put({ ...request, status: 'cancelled', held: undefined });
    }
  }

  clear(owner: string) {
    this.db.prepare('DELETE FROM pi_project_clarifications WHERE owner=?').run(owner);
    this.db.prepare('DELETE FROM pi_project_resumptions WHERE owner=?').run(owner);
    this.db.prepare('DELETE FROM pi_project_requests WHERE owner=?').run(owner);
  }
}

const normalizeName = (name: string) => name.normalize('NFC').toLowerCase();
const unquote = (value: string) => value.trim().replace(/^[「『《“"'`]|[」』》”"'`]$/gu, '').trim();
const documentName = /\.(?:md|txt|csv|tsv|xlsx?|docx?|pptx?|pdf|jsonl?|xml|html?|png|jpe?g|webp|[cm]?[jt]sx?|py|css|swift|go|rs|yaml|yml)$/iu;
export const projectQuoteIsProse = (value:string) =>
  !isAbsolute(value) && (/[，,。？！\n\r；;!?]/u.test(value) || documentName.test(unquote(value)));

/** A book-title quote can identify an existing document without its
 * extension. An explicit project classifier or known directory still wins. */
export function quotedDocumentEdit(input:string, title?:string) {
  if (!input || input.length>12000) return false;
  for (const match of input.matchAll(/(?:编辑|检查|核对|修改|读取|查看|更新|把|将|在)\s*《([^《》\n]{1,100})》\s*(?:里|中|内|的)/gu)) {
    if (title && match[1]!==unquote(title)) continue;
    const rest=input.slice(match.index!+match[0].length,match.index!+match[0].length+120).split(/[。！？\n]/u)[0];
    if (!/(?:项目|目录|仓库|代码库|功能|模块|文件夹)/u.test(rest) &&
        /(?:存回|原文件|原文|原稿|其[余他]行|其[余他]段|(?:第|这|那)[一二三四五六七八九十0-9]*[段行列页]|栏位|段落|小节)/u.test(rest))
      return true;
  }
  return false;
}

export const projectInputDigest = (input: string) => createHash('sha256').update(input.trim()).digest('hex');

export function matchingProjects<T extends { path: string }>(target: string, candidates: readonly T[], matterProjects: readonly string[] = []): T[] {
  if (isAbsolute(target)) return candidates.filter(({ path }) => path === target);
  const matches = candidates.filter(({ path }) => normalizeName(basename(path)) === normalizeName(target));
  const scoped = matches.filter(({ path }) => matterProjects.includes(path));
  return scoped.length ? scoped : matches;
}

function projectName(value: string) {
  const name = unquote(value);
  if (name.length > 4096 || !name || /^(?:我|他|她|你|我们|它|所有人|公司|这个|那个|当前|之前|原来|一份|这份|那个文件|文件|附件|自己|项目|这个项目|当前项目|you|me|us)$/iu.test(name)) return;
  if (/[\n\r]/u.test(name)) return;
  return name;
}

const codeAction = '增加|新增|添加|加上|加|接入|开发|实现|修复|修|重构|改进|更新|改|构建|排查|测试|编写|完善|上线|部署|做';
const actionObject = '(?=[\\sA-Za-z0-9「『《“"\'`/，：:]|导出|登录|功能|按钮|测试|代码|界面|首页|分页|文档|搜索|样式|报表|配置|一下|一个|一项|一份|付费|错误|崩溃|故障|问题|构建|部署|依赖|回归|$)';
const namedDelivery = new RegExp(`(?:^|[，,、：:\\s])(?:请\\s*)?(?:给|为)\\s*([^，,。；！？\\n]+?)\\s*(${codeAction})${actionObject}`, 'u');
const namedPossessive = /(?:^|[，,、：:\s])(?:请\s*)?(?:给|为|把|将|修复|修改|完善|更新|检查|重构)\s*([^，,。；！？\n]+?)的(?:导出|代码|界面|首页|测试|按钮|登录|文档|构建|功能|配置|页面|报表)/u;
const namedLocation = /(?:^|[，,、：:\s])(?:请\s*)?(?:在|到|切到|切换到|使用|选用)\s*([^，,。；！？\n]+?)(项目(?:里|中|内)?|目录(?:里|中|内)?|代码库(?:里|中|内)?|仓库(?:里|中|内)?|里|中|内)(?![里中内]|\s*(?:以及|和|与|或|、))(?:\s|[，,：:]|(?=[\p{Script=Han}])|$)/u;
// “把 A 项目里的文件…” names the container. A bare “把文件里的内容…” does not.
const objectLocation = /(?:^|[，,、：:\s])(?:请\s*)?(?:把|将|更新|修改|编辑|检查|核对|整理|读取|处理|分析|查看)\s*([^，,。；！？\n]+?)\s*(?:项目|目录|代码库|仓库)(?:里|中|内)?的/u;
const namedEnglish = /(?:^|[\s,])(?:in|inside|within|for|use|using|into)\s+(?:the\s+)?(?:project|repo(?:sitory)?|workspace)\s+/giu;
const namedAbsolute = /(?:^|[，,：:\s])(?:请\s*)?(?:在|到|用|使用|给|为|in|within|under|into|use)\s*(?:([「『《“"'`]\/[^」』》”"'`\n]+[」』》”"'`])|(\/[^\s，,。：:；;！？!?]*))(?=\s|[，,。：:；;！？!?]|$)/giu;
const explicitName = /(?:^|[，,、：:\s])(?:目标项目|项目(?:名称|目录)?|代码库|仓库)\s*[：:]\s*([^，,。；！？\n]+)/u;
const quotedTarget = /(?:^|[，,、：:\s])(?:请\s*)?(?:给|为|在|到|切到|切换到|把|将|使用|选用|更新|修改|编辑|检查|核对|整理|读取|处理|分析|查看)\s*([「『《“"'`][^」』》”"'`\n]+[」』》”"'`])(?=\s*(?:的|项目|目录|仓库|代码库|里|中|内|加|增加|添加|改|做|修|开发|实现|测试|，|,|$))/u;
const oldOrConditional = /^(?:[\s>]|[-*]\s)*(?:例如|比如|假如|假设|如果|若是|旧要求|上次(?:说|提过)|此前(?:说|提过)|引用|for example|if\b|previously\b)/iu;
const question = /(?:做到哪|进展如何|什么进度|情况如何|是哪个|有哪些|做得怎样|怎么做|如何做|是否可以|要不要|why\b|what is\b|how (?:can|do|would)\b)/iu;
const conversationalLead = /^(?:(?:本轮|这次|这一版|这一轮|麻烦(?:你|帮我)?|能(?:不能|否)?帮我|可以帮我|想请你|我想|我希望|我需要|请你|请帮(?:我|忙)|帮我|替我|帮忙|请)[，,\s]*)+/u;
const referenceLead = /^(?:不要|不在|别在|先不|忽略|只读|仅查看|仅查询|(?:先|也|另)?(?:只|仅)?\s*(?:参考|参照|借鉴)|(?:(?:please|and|then|just|only)\s+)*(?:consult(?:ing)?|refer(?:ring)? to|do not|don't)\b)/iu;
const referenceOnly = /(?:(?:只|仅)\s*(?:(?:用作|作为|当作|供|作)\s*)?|(?:用作|作为|当作|供)\s*)(?:参考|对照)/u;
const englishReference = /^\s*(?:(?:is|are)\s+)?(?:(?:only|just)\s+)?(?:as\s+(?:a\s+)?|for\s+)reference\b/iu;
const quotation = /「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|“[^”\n]*”|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]*'|`[^`\n]*`/gu;
const englishName = new RegExp(`^(?:${quotation.source}|[^\\s,;!?]+)`, 'u');
const quoteMask = '\uFFFC';
const sentenceBoundary = '[。！？；;\\r\\n]|[.!?](?=\\s|$)';
const clauseBoundary = '[，,]|(?:并且?|然后(?:再)?|接着(?:再)?|同时|后(?:再)?|再)(?=\\s*(?:在|到|切到|给|为|把|将|更新|使用|参考|参照|借鉴))' +
  '|(?<=[里中内])(?=\\s*(?:把|将))' +
  '|\\s+(?=(?:consulting|referring\\s+to)\\s+)';

function splitOutsideQuotes(value: string, boundary: string): string[] {
  const separators = new RegExp(`${quotation.source}|(${boundary})`, 'giu');
  const parts: string[] = [];
  let start = 0;
  for (const match of value.matchAll(separators)) {
    if (match[1] === undefined) continue;
    parts.push(value.slice(start, match.index));
    start = match.index + match[0].length;
  }
  parts.push(value.slice(start));
  return parts;
}

const currentProjectName = /^(本|此|当前|这个)(?:\s*项目)?$/u;
const currentProjectLead = /^(?:从|打开|依据|根据|按照?)?\s*(本|此|当前|这个)\s*项目(?:目录|文件夹)?(?=[里中内的\s]|$)/u;

/** Keep references to the current project separate from actual names. Only
 * the caller knows which directory the user has bound to this request. */
export function authoredProjectReferences(input: string, candidates: readonly { path: string }[]) {
  const names = new Set(candidates.map(({ path }) => basename(path)));
  const known = [...names].sort((left, right) => right.length - left.length).map((name) => {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const english = new RegExp(`^${literal}(?=\\s|$)`, 'iu');
    const action = new RegExp(`(?:^|[，,、：:\\s])(?:请\\s*)?(?:(?:给|为|在)\\s*)?(${literal})(?:项目)?(?:里|中|内)?\\s*(?:${codeAction})${actionObject}`, 'iu');
    const container = new RegExp(
      `(?:^|[，,、：:\\s])(?:请\\s*)?(?:(?:在|到|切到|切换到|使用|选用|更新|修改|编辑|检查|核对|整理|读取|处理|分析|查看|把|将)\\s*)?(${literal})\\s*` +
      '(?:(?:项目|仓库|代码库|目录)(?:里|中|内)?|里|中|内)(?:的|[\\s，,]|(?=读取|核对|检查|修改|更新|导出|处理|生成|整理)|$)',
      'iu',
    );
    const positioned = new RegExp(
      `(?:^|[，,、：:\\s])(?:请\\s*)?(?:在|到|切到|切换到|使用|选用)\\s*(${literal})\\s*` +
      '(?:项目|目录|代码库|仓库)?[里中内](?![里中内]|\\s*(?:以及|和|与|或|、))', 'iu',
    );
    return { english, action, container, positioned };
  });
  const authored = input.replace(/```[\s\S]*?(?:```|$)/gu, '').replace(/^\s*>.*$/gmu, '');
  const targets = new Map<string, string>();
  const current = new Set<string>();
  const add = (value?: string, explicit = false) => {
    const literal = value && unquote(value);
    const name = explicit && literal && currentProjectName.test(literal) ? literal : value && projectName(value);
    if (!name) return;
    const key = isAbsolute(name) ? name : normalizeName(name);
    if (!targets.has(key)) targets.set(key, name);
  };
  const fileObject = (value: string) => {
    const name = unquote(value);
    return !isAbsolute(name) && documentName.test(name) && !matchingProjects(name, candidates).length;
  };
  const knownEnglishName = (value: string) => known.find(({ english }) => english.test(value))?.english.exec(value)?.[0];

  for (const sentence of splitOutsideQuotes(authored, sentenceBoundary)) {
    if (oldOrConditional.test(sentence) || question.test(sentence.replace(quotation, ''))) continue;
    for (const clause of splitOutsideQuotes(sentence, clauseBoundary)) {
      const part = clause.trim().replace(conversationalLead, '');
      const prose = part.replace(quotation, '');
      if (!part || oldOrConditional.test(prose) || referenceLead.test(prose) || referenceOnly.test(prose)) continue;

      // Mask quoted interiors when looking for commands and keep their offsets
      // so the explicit-name rules can recover the original wording.
      const unquoted = part.replace(quotation, (quoted) => quoteMask.repeat(quoted.length));
      const quoted = quotedTarget.exec(part);
      const qualifier = quoted && part.slice(quoted.index + quoted[0].length).trimStart();
      const quote = quoted && unquoted[quoted.index] !== quoteMask &&
        (/^(?:项目|目录|仓库|代码库)/u.test(qualifier ?? '') || matchingProjects(unquote(quoted[1]), candidates).length ||
          (!projectQuoteIsProse(unquote(quoted[1])) &&
            !(quoted[1].startsWith('《') && quotedDocumentEdit(sentence,quoted[1])))) ? quoted[1] : undefined;
      const absolute = [...part.matchAll(namedAbsolute)].filter((match) => unquoted[match.index] !== quoteMask);
      const label = explicitName.exec(part);
      const english = [...unquoted.matchAll(namedEnglish)];
      if (quote || absolute.length || label || english.length) {
        add(quote,true);
        for (const match of absolute) add(match[1] ?? match[2]);
        if (label && unquoted[label.index] !== quoteMask) add(label[1],true);
        for (const match of english) {
          const rest = part.slice(match.index + match[0].length);
          const name = knownEnglishName(rest) ?? englishName.exec(rest)?.[0];
          if (!name) continue;
          const after = rest.slice(name.length);
          if (englishReference.test(after)) continue;
          add(name);
          const next = /^\s+(?:and|or)\s+/iu.exec(after);
          if (next) add(knownEnglishName(after.slice(next[0].length)));
        }
        continue;
      }

      // Only a complete, unquoted designator is relative. A suffix inside
      // 小账本项目, a quoted directory and a longer name remain literal.
      const relative = (value: string) => {
        const prefix = currentProjectName.exec(value.trim())?.[1];
        if (!prefix || !unquoted.replace(/\s+/gu,'').includes(prefix+'项目')) return false;
        current.add(prefix);
        return true;
      };
      const addContainer = (value: string) => { if (!relative(value)) add(value); };
      const at = namedLocation.exec(unquoted);
      // In “在星火项目中…” the location parser consumes 项目 as a classifier.
      // Preserve it as a possible literal suffix regardless of the next verb.
      // If both directories are available they are distinct user choices.
      const suffix = at?.[2].match(/^(项目|目录|代码库|仓库)[里中内]$/u)?.[1];
      const literal = at && suffix && !at[1].includes(quoteMask) ? (at[1] + suffix).trim() : undefined;
      // The first 中 can also be inside a longer name such as “星火项目中心”.
      // Keep all exact readings ending at the furthest matched position.
      const positions = literal && at ? known.flatMap(({ positioned }) => {
        const match = positioned.exec(unquoted);
        return match?.index === at.index ? [match] : [];
      }) : [];
      const end = positions.reduce((max, match) => Math.max(max, match[0].length),0);
      const coordinated = (literal ?? at?.[1])?.trim().split(/\s*(?:以及|和|与|或|、)\s*/u);
      if (at && !end && coordinated && coordinated.length > 1 && !at[1].includes(quoteMask) && !matchingProjects(at[1].trim(), candidates).length) {
        for (const name of coordinated) {
          const withoutPosition = name.replace(/[里中内]$/u, '').trim();
          const simple = withoutPosition.replace(/\s*(?:项目|目录|代码库|仓库)$/u, '').trim();
          const literal = [...new Set([name, withoutPosition, simple])].filter((alias) => matchingProjects(alias, candidates).length);
          for (const alias of literal.length ? literal : [simple]) addContainer(alias);
        }
        continue;
      }
      // Resolve literal names before inferring a name from a generic classifier. Each
      // plausible literal is retained when the classifier is also part of a name.
      const matches = known.flatMap(({ action, container }) => [action.exec(unquoted), container.exec(unquoted)])
        .filter((match) => match !== null).sort((left, right) => left.index - right.index);
      if (matches.length || end) {
        for (const match of positions) if (match[0].length === end) addContainer(match[1]);
        for (const match of matches)
          if (!end || match.index !== at?.index || match[0].length >= end) addContainer(match[1]);
        continue;
      }
      const object = objectLocation.exec(unquoted)?.[1];
      const possessive = object ?? namedPossessive.exec(unquoted)?.[1];
      const location = at && (at[2].length > 1 || matchingProjects(at[1], candidates).length || /(?:助手|平台|服务|系统|项目|应用)$/u.test(at[1])) ? at[1] : undefined;
      const delivery = namedDelivery.exec(unquoted);
      const target = possessive ?? location ?? delivery?.[1];
      if (!target) {
        const lead = currentProjectLead.exec(unquoted)?.[1];
        if (lead) current.add(lead);
        continue;
      }
      if (target.includes(quoteMask) || (!object && (!at || at[2].length === 1) && fileObject(target))) continue;
      // An unknown longer location cannot be shortened to the current
      // project merely because its name starts with a relative expression.
      if (location && target === location && currentProjectName.test(target.trim())) {
        const longer = /^(?:在|到|切到|切换到|使用|选用)\s*((?:本|此|当前|这个)项目(?:中(?!的)|[^里中内的\s])[^里中内的\s]{0,60}?)(?:项目)?[里中内](?=核对|读取|修改|检查|更新|处理|整理|生成|委托)/u.exec(unquoted);
        if (longer) { add(longer[1]); continue; }
      }
      if (relative(target)) continue;
      const name = projectName(target);
      if (name && (possessive || location || delivery?.[2] !== '做' || matchingProjects(name, candidates).length)) {
        const qualified = name.replace(/[ \t]*(?:这个|那个)?项目$/u, '').trim();
        add(!matchingProjects(name, candidates).length && matchingProjects(qualified, candidates).length ? qualified : name);
      }
    }
  }
  return {targets:[...targets.values()],current:[...current]};
}

/** Return only literal project names and paths, preserving ambiguity across clauses. */
export function authoredProjectTargets(input: string, candidates: readonly { path: string }[]): string[] {
  return authoredProjectReferences(input,candidates).targets;
}

export function authoredProjectTarget(input: string, candidates: readonly { path: string }[]): string | undefined {
  const targets = authoredProjectTargets(input, candidates);
  return targets.length === 1 ? targets[0] : undefined;
}
