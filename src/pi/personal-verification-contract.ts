/** Public projection. The original delivery receipt still controls opening content. */
export interface PersonalVerificationEvidence {
  kind: 'file' | 'body' | 'input' | 'web';
  taskId: string;
  runId: string;
  version: string;
  label: string;
  page?: number;
  /** Coordinates in a uniquely matched input snapshot. No original text is projected. */
  subject?: string;
  lines?: number[];
  /** UTF-16 sentence ends in this conclusion only, with the cited input coordinates. */
  locations?: { end: number; lines?: number[]; paragraph?: number }[];
  limitations?: { text: string; lines: number[] }[];
  disposition?: 'adopted' | 'superseded';
}

export interface PersonalVerification {
  state: 'verified' | 'incomplete' | 'repair' | 'choice' | 'missing';
  conclusion: string;
  /** A business answer bound to this batch. Never a tool grant. */
  decided?: true;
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
