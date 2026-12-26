import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MatterMaterial, MatterScope } from './matter-store';
import type { Action } from './shared';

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

export interface ProjectRequest {
  ownerId: string;
  requestId: string;
  inputDigest: string;
  status: 'ready' | 'pending' | 'committing' | 'cancelled';
  target?: string;
  matterId?: string;
  candidates: ProjectCandidate[];
  selected?: ProjectCandidate;
  defaultPath?: string;
  matterProjects?: string[];
  revoked?: string[];
  held?:
    | { kind: 'input'; input: Send; scope?: MatterScope; attachments?: MatterMaterial[]; creationDispatch: boolean }
    | { kind: 'tool'; calls: { name: string; args: Record<string, unknown> }[]; authored: string };
}

// Structural subset used by the router. The Personal board owns tokens and concurrency.
export interface ProjectDecisionRegistration {
  ownerId: string;
  key: string;
  matterId?: string;
  title: string;
  detail: string;
  choices: { id: string; label: string; detail?: string }[];
  allowReject: boolean;
  current(): boolean;
  resolve(response: { kind: 'choice'; choiceId: string } | { kind: 'reject' } | { kind: 'supplement'; text: string }):
    void | 'uncertain' | Promise<void | 'uncertain'>;
  reconcile?(): 'pending' | 'resolved' | 'uncertain';
}

export interface ProjectDecisionPublisher {
  publish(registration: ProjectDecisionRegistration): unknown;
}

export class ProjectRequests {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS pi_project_requests (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_project_requests_owner_status ON pi_project_requests(owner,status);`);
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

  pending(owner: string): ProjectRequest[] {
    return this.db.prepare("SELECT data FROM pi_project_requests WHERE owner=? AND status IN ('pending','committing')")
      .all(owner).map((row) => JSON.parse(String(row.data)) as ProjectRequest);
  }

  latest(owner: string, id: string): boolean {
    return this.db.prepare('SELECT id FROM pi_project_requests WHERE owner=? ORDER BY rowid DESC LIMIT 1')
      .get(owner)?.id === id;
  }

  cancel(owner: string, path?: string, except?: string, source?: ProjectCandidate['source']) {
    const requests = path
      ? this.db.prepare("SELECT data FROM pi_project_requests WHERE owner=? AND status<>'cancelled'")
          .all(owner).map((row) => JSON.parse(String(row.data)) as ProjectRequest)
      : this.pending(owner);
    for (const request of requests) {
      if (request.requestId === except) continue;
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
    this.db.prepare('DELETE FROM pi_project_requests WHERE owner=?').run(owner);
  }
}

const normalizeName = (name: string) => name.normalize('NFC').toLowerCase();
const unquote = (value: string) => value.trim().replace(/^[「『《“"'`]|[」』》”"'`]$/gu, '').trim();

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
const namedLocation = /(?:^|[，,、：:\s])(?:请\s*)?(?:在|到|切到|切换到|使用|选用)\s*([^，,。；！？\n]+?)(项目(?:里|中|内)?|目录(?:里|中|内)?|代码库(?:里|中|内)?|仓库(?:里|中|内)?|里|中|内)(?:\s|[，,：:]|(?=[\p{Script=Han}])|$)/u;
const namedEnglish = /(?:^|[\s,])(?:in|inside|within|for|use|using|into)\s+(?:the\s+)?(?:project|repo(?:sitory)?|workspace)\s+(?:(["'`][^"'`\n]+["'`])|([^\s,;.!?]+))/iu;
const namedAbsolute = /(?:^|[，,：:\s])(?:请\s*)?(?:在|到|用|使用|给|为|in|within|under|into|use)\s*(?:([「『《“"'`]\/[^」』》”"'`\n]+[」』》”"'`])|(\/[^\s，,。：:；;！？!?]*))(?=\s|[，,。：:；;！？!?]|$)/iu;
const explicitName = /(?:^|[，,、：:\s])(?:目标项目|项目(?:名称|目录)?|代码库|仓库)\s*[：:]\s*([^，,。；！？\n]+)/u;
const quotedTarget = /(?:^|[，,、：:\s])(?:请\s*)?(?:给|为|在|到|把|将|使用)\s*([「『《“"'`][^」』》”"'`\n]+[」』》”"'`])(?:\s*(?:的|项目|里|中|内|加|增加|添加|改|做|修|开发|实现|，|,|$))/u;
const oldOrConditional = /^(?:[\s>]|[-*]\s)*(?:例如|比如|假如|假设|如果|若是|旧要求|上次(?:说|提过)|此前(?:说|提过)|引用|不要|不在|别在|先不|只参考|只读|仅查看|仅查询|忽略|for example|if\b|previously\b)/iu;
const question = /(?:做到哪|进展如何|什么进度|情况如何|是哪个|有哪些|做得怎样|怎么做|如何做|是否可以|要不要|why\b|what is\b|how (?:can|do|would)\b)/iu;
const conversationalLead = /^(?:(?:本轮|这次|这一版|这一轮|麻烦(?:你|帮我)?|能(?:不能|否)?帮我|可以帮我|想请你|我想|我希望|我需要|请你|请帮(?:我|忙)|帮我|替我|帮忙|请)[，,\s]*)+/u;

/** Recognize authored target phrases. Quotes around directory names are meaningful; quoted work orders and fenced data are not. */
export function authoredProjectTarget(input: string, candidates: readonly { path: string }[]): string | undefined {
  const names = [...new Set(candidates.map(({ path }) => basename(path)))].sort((a, b) => b.length - a.length);
  const authored = input.replace(/```[\s\S]*?(?:```|$)/gu, '').replace(/^\s*>.*$/gmu, '');
  for (const sentence of authored.split(/[。！？；\n]/u)) {
    if (oldOrConditional.test(sentence) || question.test(sentence)) continue;
    const part = sentence.trim().replace(conversationalLead, '');
    if (!part) continue;
    const quoted = quotedTarget.exec(part)?.[1];
    const absolute = namedAbsolute.exec(part);
    const english = namedEnglish.exec(part);
    const explicit = quoted ?? absolute?.[1] ?? absolute?.[2] ?? english?.[1] ?? english?.[2] ?? explicitName.exec(part)?.[1];
    if (explicit) return projectName(explicit);
    // Try exact known names with a grammatical suffix before splitting an unknown target at a verb.
    for (const name of names) {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const beforeAction = new RegExp(`(?:^|[，,、：:\\s])(?:请\\s*)?(?:(?:给|为|在)\\s*)?(${literal})(?:项目)?(?:里|中|内)?\\s*(?:${codeAction})${actionObject}`, 'iu');
      const named = beforeAction.exec(part)?.[1];
      if (named) return named;
    }
    const possessive = namedPossessive.exec(part)?.[1];
    const at = namedLocation.exec(part);
    const location = at && (at[2].length > 1 || matchingProjects(at[1], candidates).length || /(?:助手|平台|服务|系统|项目|应用)$/u.test(at[1])) ? at[1] : undefined;
    const delivery = namedDelivery.exec(part);
    const target = possessive ?? location ?? delivery?.[1];
    if (target) {
      const name = projectName(target);
      if (name && (possessive || location || delivery?.[2] !== '做' || matchingProjects(name, candidates).length)) {
        const qualified = name.replace(/[ \t]*(?:这个|那个)?项目$/u, '').trim();
        return !matchingProjects(name, candidates).length && matchingProjects(qualified, candidates).length ? qualified : name;
      }
    }
  }
  return undefined;
}
