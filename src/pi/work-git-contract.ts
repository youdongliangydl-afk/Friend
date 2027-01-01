export type WorkGitReadRequest =
  | { op: 'status' }
  | { op: 'diff'; base?: string; path?: string }
  | { op: 'history'; cursor?: string; limit?: number }
  | { op: 'commit-diff'; hash: string; path?: string }
  | { op: 'push-preview'; remote: string; branch: string }
  | { op: 'branches' }
  | { op: 'worktrees' };

// Callers presenting a review must pass its version back with the requested write.
export type WorkGitWriteRequest = { expectedVersion?: string; allowHooks?: boolean } & (
  | { op: 'stage' | 'unstage'; paths: string[] }
  | { op: 'branch-create'; name: string; from?: string; switchTo?: boolean }
  | { op: 'branch-switch'; name: string }
  | { op: 'worktree-add'; path: string; branch?: string; newBranch?: string; from?: string }
  | { op: 'commit'; message: string }
  | { op: 'push'; remote: string; branch: string }
);

export type WorkGitRequest = WorkGitReadRequest | WorkGitWriteRequest;

export type WorkGitCommit = {
  hash: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
  refs: string[];
};

export type WorkGitPushPreview = {
  remote: string;
  url: string;
  branch: string;
  head: string;
  remoteHead: string | null;
  commits: WorkGitCommit[];
  statusVersion: string;
  version: string;
};

export type WorkGitHook = {
  name: string;
  script: string;
  operations: WorkGitWriteRequest['op'][];
};

export type WorkGitChange = {
  kind: 'tracked' | 'renamed' | 'unmerged' | 'untracked';
  path: string;
  sourcePath?: string;
  index: string;
  worktree: string;
  submodule?: string;
  staged?: { added: number; deleted: number };
  unstaged?: { added: number; deleted: number };
};

export type WorkGitStatus = {
  root: string;
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  changes: WorkGitChange[];
  hooks?: WorkGitHook[];
  commitSigning?: true;
  version: string;
  /** Identity of the current staged content, separate from the full write review. */
  stagedVersion?: string;
  /** Local desktop identity used for scoped renderer restoration. */
  worktreeIdentity?: string;
};

export type WorkGitBranch = {
  name: string;
  ref: string;
  head: string;
  current: boolean;
  remote: boolean;
  upstream: string | null;
  worktreePath: string | null;
};

export type WorkGitWorktree = {
  path: string;
  head: string | null;
  branch: string | null;
  current: boolean;
  bare: boolean;
  detached: boolean;
  locked: string | null;
  prunable: string | null;
};

export type WorkGitDiff = {
  status: WorkGitStatus;
  staged: string;
  unstaged: string;
  untracked: Array<{ path: string; patch: string; kind: 'file' | 'repository' }>;
  branch: { base: string; head: string; patch: string } | null;
};

export type WorkGitErrorCode = 'invalid-request' | 'not-repository' | 'stale' | 'git-failed' | 'cancelled';

export type WorkGitResult =
  | { ok: true; op: 'status'; status: WorkGitStatus }
  | { ok: true; op: 'diff'; diff: WorkGitDiff }
  | { ok: true; op: 'history'; root: string; commits: WorkGitCommit[]; nextCursor: string | null; worktreeIdentity?: string }
  | { ok: true; op: 'commit-diff'; root: string; commit: WorkGitCommit; files: string[]; patch: string; worktreeIdentity?: string }
  | { ok: true; op: 'push-preview'; root: string; preview: WorkGitPushPreview }
  | { ok: true; op: 'branches'; root: string; branches: WorkGitBranch[]; remotes: string[]; worktreeIdentity?: string }
  | { ok: true; op: 'worktrees'; root: string; worktrees: WorkGitWorktree[] }
  | { ok: true; op: WorkGitWriteRequest['op']; root: string; output: string; worktreePath?: string }
  | { ok: false; code: WorkGitErrorCode; message: string };
