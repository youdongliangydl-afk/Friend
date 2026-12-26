import type { ProjectCandidateConfirmation, ProjectCandidateResult, ProjectCandidateReview } from '../tools/project-candidate';

export type { ProjectCandidateReview, ProjectCandidateResult };
export type ProjectCandidateRequest = { sessionId: string; messageId: string; path: string } & (
  | { op: 'review' }
  | ({ op: 'apply' } & ProjectCandidateConfirmation)
);
export interface ProjectCandidateResponses {
  review: ProjectCandidateReview;
  apply: ProjectCandidateResult;
}
