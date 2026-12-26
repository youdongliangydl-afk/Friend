export type FollowupAction = 'check' | 'retry' | 'stop';

export type ProjectFollowupRequest = { ownerId: string } & (
  | { op: 'read' }
  | { op: 'recent' }
  | { op: 'case'; caseId: string; token: string; action: FollowupAction }
  | { op: 'project'; sessionId?: string; workspace: string; enabled: boolean }
  | { op: 'pause'; sessionId: string; workspace: string; paused: boolean }
);

export type FollowupStatus =
  | 'queued' | 'diagnosing' | 'waiting' | 'approval' | 'applying' | 'verifying'
  | 'diagnosed' | 'applied' | 'verified' | 'verification-failed'
  | 'recovered' | 'declined' | 'conflict' | 'interrupted' | 'cancelled';

export interface ProjectFollowupCase {
  id: string;
  sourceId: string;
  sourceTitle: string;
  workspace: string;
  failureId: string;
  diagnosticId?: string;
  diagnosticReplyId?: string;
  diagnosticReadId?: string;
  command: string;
  cwd: string;
  exitCode: number;
  status: FollowupStatus;
  at: number;
  reason?: string;
  note?: string;
  controls?: { token: string; actions: FollowupAction[] };
  latestFailure?: { id: string; exitCode: number; count: number };
  previousRepairs?: (NonNullable<ProjectFollowupCase['repair']> & {
    verificationId?: string;
    isolatedVerification?: ProjectFollowupCase['isolatedVerification'];
  })[];
  checked?: { path: string; hash?: string; matches: 'before' | 'after' | 'other' | 'unknown' };
  repair?: {
    path: string;
    beforeHash: string;
    afterHash: string;
    mode: 'automatic' | 'approved';
    observedOnly?: boolean;
  };
  verificationId?: string;
  isolatedVerification?: {
    id: string;
    version: string;
    status: 'running' | 'verified' | 'failed' | 'unavailable' | 'stale';
    exitCode?: number;
    durationMs?: number;
    retainedId?: string;
  };
}

export interface ProjectFollowupView {
  ownerId: string;
  projects: string[];
  targets: { id: string; workspace: string; title: string }[];
  sources: { id: string; paused: boolean }[];
  cases: ProjectFollowupCase[];
}
