import { safeReadTargetPath, type Session } from '../shared';
import { isAssistantOwnedSession } from './product-workspace-mode';
import { ordinaryWorkDisplay } from './work-preview-model';

export type WorkFile = { id: string; workspace: string; path: string };
export type ProjectSource = Pick<WorkFile, 'id' | 'workspace'>;
export type FileIndex = { files: WorkFile[]; skipped: number; limited: boolean };
export const fileKey = (file: WorkFile) => 'file:' + JSON.stringify([file.workspace, file.path]);

export function projectSessionAvailable(session?: Session, workspace = session?.workspace): session is Session {
  return !!session && !!workspace && session.workspace === workspace && !session.temporary &&
    !session.archived && !session.projectDiagnosis && !isAssistantOwnedSession(session);
}

export function projectSessions(sessions: readonly Session[], workspace: string) {
  return sessions.filter(session => projectSessionAvailable(session, workspace))
    .sort((a, b) => b.updated - a.updated);
}

type ProjectLanding = { type: 'open'; session: Session; resume: boolean } | { type: 'choose'; previous: boolean };

// Keep only lookup keys in this window. Titles, text and commands are resolved again from the
// current, mode-scoped palette. A session moved to another project cannot reopen an old file.
export class WorkVisits {
  private recent: { key: string; file?: WorkFile }[] = [];
  private projectVisits = new Map<string, string>();
  remember(key: string, file?: WorkFile) {
    this.recent = [{ key, file }, ...this.recent.filter(item => item.key !== key)].slice(0, 30);
  }
  rememberFile(file: WorkFile) {
    if (safeReadTargetPath(file.path)) this.remember(fileKey(file), file);
  }
  rememberProject(session?: Session) {
    if (projectSessionAvailable(session)) this.projectVisits.set(session.workspace, session.id);
  }
  projectLanding(workspace: string, sessions: readonly Session[]): ProjectLanding {
    const previous = this.projectVisits.get(workspace);
    if (previous !== undefined) {
      const session = sessions.find(s => s.id === previous && projectSessionAvailable(s, workspace));
      return session ? { type: 'open', session, resume: true } : { type: 'choose', previous: true };
    }
    const [session] = projectSessions(sessions, workspace);
    return session ? { type: 'open', session, resume: false } : { type: 'choose', previous: false };
  }
  files(sessions: Session[]) {
    const available = new Map(sessions.filter(ordinaryWorkDisplay).map(s => [s.id, s.workspace]));
    return this.recent.flatMap(({ file }) =>
      file && available.get(file.id) === file.workspace ? [file] : []);
  }
  resolve<T extends { id: string }>(entries: T[]) {
    const byId = new Map(entries.map(e => [e.id, e]));
    return this.recent.flatMap(({ key }) => {
      const entry = byId.get(key);
      return entry ? [entry] : [];
    }).slice(0, 5);
  }
}

export function fileSources(sessions: Session[], current?: Session) {
  const sources = new Map<string, ProjectSource>();
  for (const s of sessions) {
    if (!ordinaryWorkDisplay(s) || (s.id !== current?.id && sources.has(s.workspace))) continue;
    sources.set(s.workspace, { id: s.id, workspace: s.workspace });
  }
  return [...sources.values()].sort((a, b) => Number(b.id === current?.id) - Number(a.id === current?.id));
}

// Use only names exposed by the ordinary Work file tree. Walk breadth first so one large project
// does not monopolize the palette. The host bounds each directory page at 100 entries.
export async function indexWorkFiles(
  sources: ProjectSource[],
  list: (id: string, dir: string) => Promise<string[]>,
  cancelled: () => boolean,
): Promise<FileIndex> {
  const maxDirectories = 64;
  const result: FileIndex = { files: [], skipped: 0, limited: sources.length > maxDirectories };
  const queue = sources.slice(0, maxDirectories).map(source => ({ source, dir: '' }));
  for (const { source, dir } of queue) {
    if (cancelled()) break;
    try {
      const paths = await list(source.id, dir);
      if (paths.length >= 100) result.limited = true;
      for (const path of paths) {
        if (!path.startsWith(dir) || !safeReadTargetPath(path) || path.slice(dir.length).startsWith('.')) continue;
        if (!path.endsWith('/')) result.files.push({ ...source, path });
        else if (queue.length < maxDirectories) queue.push({ source, dir: path });
        else result.limited = true;
      }
    } catch {
      result.skipped++;
    }
  }
  return result;
}
