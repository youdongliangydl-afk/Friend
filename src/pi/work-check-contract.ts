export interface WorkCheckQuantity {
  value: number;
  unit: 'px' | 'ms' | 's' | '%' | 'rem' | 'em';
}

export interface WorkCheckMeasurement {
  width: number;
  height: number;
  expected: WorkCheckQuantity & { operator: '=' | '<' | '>' | '<=' | '>=' };
  actual: WorkCheckQuantity;
}

/** Created by run_tests from the local input snapshot and process receipt. */
export interface WorkTestReceipt {
  schema: 1;
  identity: string;
  version: string;
  manifestHash: string;
  status: 'passed' | 'failed';
  /** Frozen relative source entries. Authority is rechecked before each read. */
  inputPaths: readonly string[];
  /** Original filesystem observations. Personal may compare these without reading other sources. */
  metadata?: { inputs: string; manifest: string; targetHash?: string };
  target?: { path: string; measurement?: WorkCheckMeasurement };
}

/** Safe to present outside Work after the query's authority is revalidated. */
export interface WorkCheckResult {
  status: 'current' | 'failed' | 'stale' | 'unconfirmed';
  at?: number;
  measurement?: WorkCheckMeasurement;
  /** Actual outcome on the captured version. Never the current version's outcome. */
  recorded?: 'passed' | 'failed';
}

export interface WorkCheckRequest {
  sessionId: string;
  messageIds: readonly string[];
}

export type WorkCheckResults = Record<string, WorkCheckResult>;
