import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSkillName, MAX_SKILL_BYTES } from '../core/skills';
import { parseSkillDocument } from '../desktop/skill-package';
import { WorkspaceFiles } from '../tools/files';
import { directoryEntries } from '../tools/workspace-directory';
import type { StoredSession } from './catalog';
import { projectCertificate } from './project-target';
import type { PiResources } from './resources';
import { WorkExtensionFiles, type WorkExtensionIssue } from './work-extensions-files';
import {
  projectSkillSession, type ProjectSkillRequest, type ProjectSkillResponse, type ProjectSkillSummary,
} from './work-skill';

const sources = ['.agents/skills', '.claude/skills', '.codex/skills'];
const limit = 128;
const maxBytes = 2 * 1024 * 1024;
const unsafe = /[\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const stale = '项目或技能已变化，请重新查看。';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function projectKey(s: StoredSession) {
  if (!projectSkillSession(s) || s.readFiles || s.personalHome || s.workspace === '/') return;
  const identity = projectCertificate(s.workspace);
  if (identity) return digest(identity);
}

function skillName(path: string) {
  if (typeof path !== 'string' || path.length > 100) return;
  const name = path.split('/')[2];
  if (isSkillName(name) && sources.some(dir => path === dir + '/' + name)) return name;
}

function resourcePath(file: string) {
  return typeof file === 'string' && file.length <= 512 && !unsafe.test(file) &&
    file.split('/').every(part => part && !part.startsWith('.'));
}

type Grant = { path: string; revision: string; files: string[] };

function grants(db: DatabaseSync, project: string) {
  const results = new Map<string, Grant>();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_project_skills'").get()) return results;
  for (const row of db.prepare('SELECT path,revision,files FROM work_project_skills WHERE project=? LIMIT 16').all(project)) {
    const path = String(row.path);
    if (!skillName(path)) continue;
    let files: unknown;
    try { files = JSON.parse(String(row.files)); }
    catch { continue; }
    if (!Array.isArray(files) || files.length > limit || !files.every(resourcePath) || files[0] !== 'SKILL.md') continue;
    results.set(path, { path, revision: String(row.revision), files });
  }
  return results;
}

async function manifest(workspace: string, path: string) {
  const files = ['SKILL.md'];
  let remaining = limit;
  async function walk(prefix: string, depth: number) {
    if (depth > 6) throw Error('配套文件目录超过 6 层。');
    const result = await directoryEntries(workspace, path + prefix, { maxEntries: remaining });
    if (result.truncated) throw Error('技能目录超过 128 项，请精简后再试。');
    remaining -= result.scanned;
    for (const entry of result.entries) {
      const file = entry.path.slice(path.length + 1);
      if (entry.name.startsWith('.') || file === 'SKILL.md') continue;
      if (!resourcePath(file)) throw Error('配套文件路径不可用。');
      if (entry.kind === 'directory') await walk('/' + file, depth + 1);
      else files.push(file);
    }
  }
  await walk('', 0);
  return files;
}

// Validate only explicit local references. Prose and external documentation
// do not authorize reading any additional path.
function dependencyIssue(text: string, files: string[]) {
  const refs = new Set<string>();
  if (/(?:^|[\s`"'（(])(?:\.\.\/|~?\/)[^\s`"'）)]+\.[a-zA-Z0-9]+/u.test(text))
    return '配套文件路径越界，请检查技能说明。';
  for (const match of text.matchAll(/\]\(<?([^\n)>]+)>?\)/gu)) {
    const value = match[1].split(/\s+["']/u)[0].split(/[?#]/u)[0];
    if (value && !/^(?:https?:|mailto:)/iu.test(value)) refs.add(value);
  }
  for (const match of text.matchAll(/(?:^|[\s`"'（(])((?:\.{1,2}\/)*(?:scripts|references|templates|assets)\/[\p{L}\p{N}_.+\/-]+\.[a-zA-Z0-9]+)/gu))
    refs.add(match[1]);
  for (const ref of refs) {
    let file: string;
    try { file = decodeURIComponent(ref).replace(/^(?:\.\/)+/u, ''); }
    catch { return '配套文件路径无效，请检查技能说明。'; }
    if (!resourcePath(file)) return '配套文件路径越界或不可用，请检查技能说明。';
    if (!files.includes(file)) return '缺少配套文件或链接不可用 · ' + file;
  }
}

function readPackage(workspace: string, project: string, path: string, files: string[]) {
  const reader = new WorkspaceFiles(workspace, { canonicalRoot: true });
  const hashes: string[] = [];
  let remaining = maxBytes;
  let issue: string | undefined;
  let description = '';
  let instructions = '';
  for (const file of files) {
    try {
      const target = path + '/' + file;
      if (file === 'SKILL.md') {
        const doc = reader.readText(target, MAX_SKILL_BYTES);
        if (doc.path !== target) throw Error();
        hashes.push(doc.hash);
        try {
          if (unsafe.test(doc.content.replace(/[\n\r\t\\]/g, ''))) throw Error('技能说明包含不可显示的字符。');
          const skill = parseSkillDocument(skillName(path)!, doc.content);
          description = skill.description;
          instructions = '技能目录为项目内的 ' + path + '/，相对路径以此为准。执行脚本仍需遵守会话权限。\n' + skill.instructions;
          issue = Buffer.byteLength(instructions) > MAX_SKILL_BYTES ? '技能说明与路径合计超过 16 KiB。' :
            dependencyIssue(skill.instructions, files);
        } catch (error) { issue = error instanceof Error ? error.message : '技能格式无效。'; }
      } else {
        const { bytes, hash } = reader.readPreviewSnapshot(target, remaining);
        hashes.push(hash);
        remaining -= bytes.length;
      }
    } catch {
      issue = file === 'SKILL.md' ? '无法读取 SKILL.md，请检查文件、链接和 16 KiB 大小限制。' :
        '无法读取 ' + file + '，请检查链接和配套文件总量（最多 2 MiB）。';
      hashes.push('');
    }
  }
  const revision = digest([project, path, files, hashes]);
  // Bind the model's lookup name to both the project and the reviewed version.
  // A draft copied into another project cannot resolve to its same-named skill.
  const name = 'project-' + skillName(path)!.slice(0, 39).replace(/-$/, '') + '-' + revision.slice(0, 16);
  return { name, description, instructions, revision, issue, hashes };
}

/** Called for ordinary Work sessions only. No discovery at worker startup.
 * Resolve pinned paths only and never silently load an edited revision. */
export function projectSkillResources(db: DatabaseSync, s: StoredSession, base: PiResources): PiResources {
  const key = projectKey(s);
  if (!key || s.disabledTools?.includes('read_skill')) return base;
  const skills = [...(base.skills ?? [])];
  for (const grant of grants(db, key).values()) {
    const skill = readPackage(s.workspace, key, grant.path, grant.files);
    if (skill.issue || skill.revision !== grant.revision || skills.some(item => item.name === skill.name)) continue;
    skills.push({ name: skill.name, description: skill.description, enabled: true, scope: 'project',
      sha256: skill.revision, instructions: skill.instructions });
  }
  return skills.length === (base.skills?.length ?? 0) || projectKey(s) !== key ? base : { ...base, skills };
}

type ProjectAccess = {
  db: DatabaseSync;
  session: (id: string) => StoredSession;
  installed: () => string[];
  prepareChange: (workspace: string) => () => Promise<void>;
};

export async function handleProjectSkill(
  request: ProjectSkillRequest, access: ProjectAccess,
): Promise<ProjectSkillResponse> {
  const { id, workspace, action } = request;
  if (typeof id !== 'string' || !id) throw Error('请先选择普通 Work 项目。');
  const session = access.session(id);
  const project = projectKey(session);
  if (!project || workspace !== session.workspace || session.id !== id) throw Error(stale);
  const current = () => {
    const latest = access.session(id);
    if (latest.id !== id || projectKey(latest) !== project) throw Error(stale);
    return latest;
  };
  const { db } = access;
  if (action === 'list' || action === 'find') {
    const paths = new Set<string>();
    const issues: WorkExtensionIssue[] = [];
    if (action === 'find') {
      const files = new WorkExtensionFiles('work', workspace, issues);
      if (files.root !== workspace) throw Error(stale);
      for (const dir of sources) {
        const entries = await files.directory(dir);
        current();
        for (const entry of entries) {
          if (entry.kind !== 'directory' || !isSkillName(entry.name)) continue;
          const path = dir + '/' + entry.name;
          if (files.read(path + '/SKILL.md', MAX_SKILL_BYTES)) paths.add(path);
        }
      }
    }
    current();
    const saved = grants(db, project);
    for (const path of saved.keys()) paths.add(path);
    const items: ProjectSkillSummary[] = [...paths].map(path => {
      const grant = saved.get(path);
      const skill = grant && readPackage(workspace, project, path, grant.files);
      const issue = grant && skill && (skill.issue || (grant.revision !== skill.revision ? stale : undefined));
      return { path, name: skillName(path)!, enabled: !!grant, issue };
    });
    current();
    return { status: 'projectList', items, issues: issues.map(issue => issue.path + ' · ' + issue.detail) };
  }
  if (!('path' in request) || !skillName(request.path)) throw Error('请选择项目内的技能。');
  const { path } = request;
  const name = skillName(path)!;
  let files: string[] = [];
  let issue: string | undefined;
  try { files = await manifest(workspace, path); }
  catch (error) {
    issue = error instanceof Error && /^配套文件|^技能目录/u.test(error.message)
      ? error.message : '技能目录已移动或无法读取，请重新查找。';
  }
  const latest = current();
  const skill = readPackage(workspace, project, path, files);
  const saved = grants(db, project);
  const grant = saved.get(path);
  issue ??= skill.issue;
  if (access.installed().includes(skill.name)) issue = '技能名称与已安装技能冲突，请先处理同名技能。';
  const revisionIssue = grant && grant.revision !== skill.revision ? '技能或配套文件已变化，请先关闭，再核对并启用。' : undefined;
  const revision = digest([id, skill.revision, grant?.revision]);
  const item = { path, name, description: skill.description, enabled: !!grant, files, issue: issue ?? revisionIssue, revision };
  if (action === 'inspect') return { status: 'projectDetail', item };
  if (!('revision' in request) || revision !== request.revision) throw Error(stale);
  if (action === 'preview') {
    if (!files.includes(request.file)) throw Error('请选择列出的文件。');
    let preview: ReturnType<WorkspaceFiles['readText']>;
    try {
      preview = new WorkspaceFiles(workspace, { canonicalRoot: true })
        .readText(path + '/' + request.file, 256 * 1024);
    } catch { throw Error('仅可查看 256 KiB 以内的 UTF-8 普通文本文件。'); }
    current();
    if (preview.hash !== skill.hashes[files.indexOf(request.file)]) throw Error(stale);
    return { status: 'projectPreview', content: preview.content };
  }
  if (action !== 'disable') {
    if (item.issue) throw Error(item.issue);
    if (latest.disabledTools?.includes('read_skill')) throw Error('当前会话未开放技能读取。');
  }
  if (action === 'draft' && grant) return {
    status: 'projectDraft',
    text: '请使用本项目技能「' + name + '」（' + path + '/SKILL.md），先通过 read_skill 读取「' +
      skill.name + '」。如该版本不可用，请停下并告诉我。',
  };
  if (!(action === 'enable' && !grant || action === 'disable' && grant)) throw Error(stale);
  const release = access.prepareChange(workspace);
  current();
  if (action === 'enable') {
    if (saved.size >= 16) throw Error('每个项目最多启用 16 个技能。');
    db.exec(`CREATE TABLE IF NOT EXISTS work_project_skills(
      project TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL, files TEXT NOT NULL,
      PRIMARY KEY(project,path)) STRICT`);
    db.prepare('INSERT INTO work_project_skills VALUES(?,?,?,?)').run(project, path, skill.revision, JSON.stringify(files));
  } else {
    db.prepare('DELETE FROM work_project_skills WHERE project=? AND path=?').run(project, path);
  }
  await release();
  current();
  return { status: 'projectDetail', item: { ...item, enabled: action === 'enable',
    revision: digest([id, skill.revision, action === 'enable' ? skill.revision : undefined]),
    issue } };
}
