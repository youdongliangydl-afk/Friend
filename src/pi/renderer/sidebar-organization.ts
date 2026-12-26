export type Section = { id: string; name: string };
export type Organization = {
  sections: Section[];
  projectSection: Record<string, string>;
  sessionSection: Record<string, string>;
  projectNames: Record<string, string>;
  pinned: string[];
};
export type Target = { project: string } | { session: string };
export type OrganizationAction =
  | { type: 'create'; id: string; name: string; target?: Target }
  | { type: 'rename'; id: string; name: string }
  | { type: 'remove'; id: string }
  | { type: 'move'; target: Target; id?: string }
  | { type: 'projectName'; project: string; name: string }
  | { type: 'pin'; project: string }
  | { type: 'reorder'; id: string; direction: -1 | 1 };

export const organizationKey = 'friend:sidebar-organization-v1';

const temporaryProject = '__forest-temporary__';
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isProjectKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== temporaryProject &&
  !value.includes('\0') &&
  (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value));

function field(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function normalizeName(value: string): string {
  return Array.from(value.normalize('NFKC').trim()).slice(0, 40).join('');
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('分区名称无效');
  const name = normalizeName(value);
  if (!name) throw new Error('分区名称不能为空');
  return name;
}

function put(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function withEntry(
  source: Record<string, string>,
  key: string,
  value: string | undefined,
): Record<string, string> {
  const next: Record<string, string> = { ...source };
  if (value === undefined) delete next[key];
  else put(next, key, value);
  return next;
}

function readSections(value: unknown): Section[] {
  if (!Array.isArray(value)) return [];
  const sections: Section[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const item of value) {
    const rawId = field(item, 'id');
    const rawName = field(item, 'name');
    if (typeof rawId !== 'string' || typeof rawName !== 'string') continue;
    const id = rawId.trim();
    const name = normalizeName(rawName);
    const key = name.toLowerCase();
    if (!id || !name || ids.has(id) || names.has(key)) continue;
    ids.add(id);
    names.add(key);
    sections.push({ id, name });
  }
  return sections;
}

function readSectionMap(value: unknown, ids: Set<string>, isProject: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(value)) return result;
  for (const [key, raw] of Object.entries(value)) {
    if (unsafeKeys.has(key) || !key || typeof raw !== 'string') continue;
    if (isProject && !isProjectKey(key)) continue;
    const id = raw.trim();
    if (ids.has(id)) put(result, key, id);
  }
  return result;
}

function readNames(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(value)) return result;
  for (const [project, raw] of Object.entries(value)) {
    if (unsafeKeys.has(project) || !isProjectKey(project)) continue;
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (name) put(result, project, name);
  }
  return result;
}

function readPinned(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const pinned: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isProjectKey(item) || seen.has(item)) continue;
    seen.add(item);
    pinned.push(item);
  }
  return pinned;
}

export function loadOrganization(): { state: Organization; notice?: string } {
  const empty = () => readOrganization(undefined);
  let raw: string | null;
  try {
    raw = localStorage.getItem(organizationKey);
  } catch {
    return { state: empty(), notice: '无法读取本地分区数据，已使用默认分区' };
  }
  if (raw == null) return { state: empty() };
  try {
    return { state: readOrganization(JSON.parse(raw)) };
  } catch {
    return { state: empty(), notice: '本地分区数据损坏，已恢复默认分区' };
  }
}

export function readOrganization(value: unknown): Organization {
  const sections = readSections(field(value, 'sections'));
  const ids = new Set(sections.map((section) => section.id));
  return {
    sections,
    projectSection: readSectionMap(field(value, 'projectSection'), ids, true),
    sessionSection: readSectionMap(field(value, 'sessionSection'), ids, false),
    projectNames: readNames(field(value, 'projectNames')),
    pinned: readPinned(field(value, 'pinned')),
  };
}

function clone(state: Organization): Organization {
  return {
    sections: state.sections.map((section) => ({ ...section })),
    projectSection: { ...state.projectSection },
    sessionSection: { ...state.sessionSection },
    projectNames: { ...state.projectNames },
    pinned: [...state.pinned],
  };
}

function assertId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('分区 ID 无效');
  return value.trim();
}

function assertProject(value: unknown): string {
  if (value === temporaryProject) throw new Error('临时项目不能作为操作目标');
  if (!isProjectKey(value)) throw new Error('项目标识无效');
  return value;
}

function parseTarget(target: unknown): { kind: 'project' | 'session'; id: string } {
  if (!isRecord(target)) throw new Error('无效的目标');
  const hasProject = Object.hasOwn(target, 'project');
  const hasSession = Object.hasOwn(target, 'session');
  if (hasProject === hasSession) throw new Error('无效的目标');
  const value: unknown = hasProject ? target['project'] : target['session'];
  if (hasProject) {
    if (value === temporaryProject) throw new Error('临时项目不能作为操作目标');
    if (!isProjectKey(value)) throw new Error('无效的目标');
    return { kind: 'project', id: value };
  }
  if (typeof value !== 'string' || !value.trim()) throw new Error('无效的目标');
  return { kind: 'session', id: value };
}

function sectionIndex(sections: Section[], id: string): number {
  const index = sections.findIndex((section) => section.id === id);
  if (index < 0) throw new Error('分区不存在');
  return index;
}

function assertUniqueName(sections: Section[], name: string, except = -1): void {
  const key = name.toLowerCase();
  const duplicate = sections.some(
    (section, index) => index !== except && normalizeName(section.name).toLowerCase() === key,
  );
  if (duplicate) throw new Error('分区名称已存在');
}

function dropSection(source: Record<string, string>, id: string): Record<string, string> {
  const next: Record<string, string> = { ...source };
  for (const key of Object.keys(next)) if (next[key] === id) delete next[key];
  return next;
}

export function organize(state: Organization, action: OrganizationAction): Organization {
  switch (action.type) {
    case 'create': {
      const id = assertId(action.id);
      if (state.sections.some((section) => section.id === id)) throw new Error('分区 ID 已存在');
      const name = cleanName(action.name);
      assertUniqueName(state.sections, name);
      const target = action.target === undefined ? undefined : parseTarget(action.target);
      const next = clone(state);
      next.sections.push({ id, name });
      if (target?.kind === 'project') next.projectSection = withEntry(next.projectSection, target.id, id);
      else if (target?.kind === 'session')
        next.sessionSection = withEntry(next.sessionSection, target.id, id);
      return next;
    }
    case 'rename': {
      const id = assertId(action.id);
      const index = sectionIndex(state.sections, id);
      const name = cleanName(action.name);
      assertUniqueName(state.sections, name, index);
      const next = clone(state);
      next.sections[index] = { id, name };
      return next;
    }
    case 'remove': {
      const id = assertId(action.id);
      sectionIndex(state.sections, id);
      const next = clone(state);
      next.sections = next.sections.filter((section) => section.id !== id);
      next.projectSection = dropSection(next.projectSection, id);
      next.sessionSection = dropSection(next.sessionSection, id);
      return next;
    }
    case 'move': {
      const target = parseTarget(action.target);
      let id: string | undefined;
      if (action.id !== undefined) {
        id = assertId(action.id);
        sectionIndex(state.sections, id);
      }
      const next = clone(state);
      if (target.kind === 'project') next.projectSection = withEntry(next.projectSection, target.id, id);
      else next.sessionSection = withEntry(next.sessionSection, target.id, id);
      return next;
    }
    case 'projectName': {
      const project = assertProject(action.project);
      if (typeof action.name !== 'string') throw new Error('项目名称无效');
      const name = action.name.trim();
      const next = clone(state);
      next.projectNames = withEntry(next.projectNames, project, name || undefined);
      return next;
    }
    case 'pin': {
      const project = assertProject(action.project);
      const next = clone(state);
      next.pinned = next.pinned.includes(project)
        ? next.pinned.filter((item) => item !== project)
        : [...next.pinned, project];
      return next;
    }
    case 'reorder': {
      if (action.direction !== -1 && action.direction !== 1) throw new Error('排序方向无效');
      const id = assertId(action.id);
      const index = sectionIndex(state.sections, id);
      const next = clone(state);
      const target = index + action.direction;
      if (target < 0 || target >= next.sections.length) return next;
      const current = next.sections[index]!;
      next.sections[index] = next.sections[target]!;
      next.sections[target] = current;
      return next;
    }
    default:
      throw new Error('未知操作');
  }
}

export function sectionFor(state: Organization, target: Target): string | undefined {
  if (!isRecord(target)) return undefined;
  const hasProject = Object.hasOwn(target, 'project');
  const hasSession = Object.hasOwn(target, 'session');
  if (hasProject === hasSession) return undefined;
  const rawTarget = target as unknown as Record<string, unknown>;
  const value = rawTarget[hasProject ? 'project' : 'session'];
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (hasProject && !isProjectKey(value)) return undefined;
  const map = hasProject ? state.projectSection : state.sessionSection;
  if (!isRecord(map) || !Object.hasOwn(map, value)) return undefined;
  const id = map[value];
  if (typeof id !== 'string') return undefined;
  return state.sections.some((section) => section.id === id) ? id : undefined;
}

export function projectName(state: Organization, project: string): string {
  if (typeof project !== 'string') return '';
  const names = state.projectNames;
  if (isRecord(names) && Object.hasOwn(names, project)) {
    const saved = names[project];
    if (typeof saved === 'string' && saved.trim()) return saved;
  }
  const clean = project.replace(/[\\/]+$/, '');
  return clean.split(/[\\/]/).pop() || project;
}

/** Only compare already visible sidebar rows. Never use the saved project list to
 * make a private, revoked or filtered-out project discoverable by its name. */
export function projectPathHints(state: Organization, visible: readonly string[]) {
  const groups = new Map<string,string[]>();
  const hints = new Map<string,string>();
  for (const path of new Set(visible)) {
    if (!isProjectKey(path)) continue;
    const name = projectName(state,path).normalize('NFC').toLowerCase();
    const set = groups.get(name) ?? [];
    set.push(path);
    groups.set(name,set);
  }
  for (const paths of groups.values()) {
    if (paths.length < 2) continue;
    const parts = paths.map((path)=>path.split(/[\\/]/).filter(Boolean));
    // Differing leaf names are useful when the user assigned two equal aliases.
    if (new Set(parts.map((parts)=>parts.at(-1))).size === 1)
      for (const row of parts) row.pop();
    const maxDepth = parts.reduce((max,row)=>Math.max(max,row.length),1);
    for (let depth=1; depth<=maxDepth+1; depth++) {
      const labels = parts.map((row)=>row.length<depth ? '/'+row.join('/') : row.slice(-depth).join('/'));
      if (new Set(labels).size !== paths.length) continue;
      paths.forEach((path,i)=>hints.set(path,labels[i]));
      break;
    }
  }
  return hints;
}
