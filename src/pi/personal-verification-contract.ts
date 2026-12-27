/** Public projection. The original delivery receipt still controls opening content. */
export interface PersonalVerificationEvidence {
  kind: 'file' | 'body' | 'input' | 'web';
  taskId: string;
  runId: string;
  version: string;
  label: string;
  page?: number;
}

export interface PersonalVerification {
  state: 'verified' | 'incomplete' | 'repair' | 'choice' | 'missing';
  conclusion: string;
  basis: string[];
  limitations: string[];
  nextStep?: string;
  evidence: PersonalVerificationEvidence[];
  /** Proposed targets, never permission to write or launch a run. */
  repairTaskIds: string[];
  /** Transient. Send only the named discrepancy to its original task. */
  repairDetails?: { taskId: string; detail: string }[];
  /** Identifies the scope and its evidence, independent of report id and time. */
  fingerprint: string;
}
