import type { WorkGitStatus } from '../work-git-contract';
import { groupChanges, type FileChoice, type patchLines } from './work-repository-model';

export type PatchLine = ReturnType<typeof patchLines>[number];
export type PatchAnchor = PatchLine & { offset: number; left: number };
export type FileLocation = FileChoice & { anchor?: PatchAnchor };
export type HistoryLocation = { hash: string; path?: string; anchor?: PatchAnchor };
export type StagedScope = { version: string; paths: string[] };
export type CommitDraft = { message: string; scope: StagedScope };
export type RepositoryView = {
  page: 'files' | 'history' | 'commit';
  file?: FileLocation;
  history?: HistoryLocation | null;
  historyScroll?: number;
  draft?: CommitDraft;
};

export const initialRepositoryView: RepositoryView = { page: 'files' };

export function repositoryScope(workspace: string, status: WorkGitStatus) {
  return JSON.stringify([workspace, status.root, status.worktreeIdentity]);
}

export function createRepositoryMemory() {
  const sessions = new Map<string, { scope: string; view: RepositoryView }>();
  return {
    get(id: string, scope: string) {
      const saved = sessions.get(id);
      return saved?.scope === scope ? saved.view : initialRepositoryView;
    },
    set(id: string, scope: string, view: RepositoryView) {
      sessions.set(id, { scope, view });
    },
  };
}

// Each desktop window runs a separate renderer. This state ends with the window.
export const repositoryMemory = createRepositoryMemory();

export function hasFile(status: WorkGitStatus, choice: FileChoice) {
  return groupChanges(status.changes)[choice.side].some(file => file.path === choice.path);
}

export function stagedScope(status: WorkGitStatus): StagedScope {
  return {
    version: status.stagedVersion ?? status.version,
    paths: groupChanges(status.changes).staged.map(file => file.path),
  };
}

export function stagedChange(previous: StagedScope | undefined, current: StagedScope) {
  if (!previous || previous.version === current.version) return;
  const added = current.paths.filter(path => !previous.paths.includes(path));
  const removed = previous.paths.filter(path => !current.paths.includes(path));
  return { added, removed };
}

export function anchorIndex(lines: PatchLine[], anchor: PatchAnchor) {
  const index = lines.findIndex(line => matchesAnchor(line, anchor));
  return index < 0 || lines.findIndex((line, i) => i > index && matchesAnchor(line, anchor)) >= 0 ? -1 : index;
}

function matchesAnchor(line: PatchLine, anchor: PatchAnchor) {
  return line.old === anchor.old && line.next === anchor.next && line.mark === anchor.mark && line.text === anchor.text;
}
