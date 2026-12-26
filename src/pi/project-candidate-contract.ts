import type { ProjectCandidateConfirmation, ProjectCandidateResult, ProjectCandidateReview } from '../tools/project-candidate';
import type { CandidateResolution } from '../tools/project-integration';

export type { ProjectCandidateReview, ProjectCandidateResult };
export type ProjectCandidateRequest = { sessionId: string; messageId: string } & (
  | { op: 'inspect' }
  | { op: 'review'; path: string }
  | ({ op: 'apply' } & ProjectCandidateConfirmation)
);

export interface CandidateProgress {
  version: string;
  integratedVersion?: string;
  kind: 'plain' | 'git' | 'linked';
  files: {
    path: string;
    state: ProjectCandidateReview['state'] | 'unavailable' | 'published' | 'changed'
      | 'delete-kept' | 'delete-changed' | 'delete-missing';
    resolutions: CandidateResolution[];
  }[];
  omitted: number;
  testManifest?: string;
  incomplete: boolean;
  test: 'missing' | 'passed' | 'stale' | 'unconfirmed';
}

export interface ProjectCandidateResponses {
  review: ProjectCandidateReview;
  apply: ProjectCandidateResult;
  inspect: CandidateProgress;
}
