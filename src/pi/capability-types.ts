export interface CapabilitySummary {
  id: string;
  name: string;
  description: string;
  version: number;
  enabled: boolean;
  updatedAt: number;
  testCount: number;
  hasPanel?: boolean;
  pinned?: boolean;
}

export interface CapabilityTest {
  input: unknown;
  expected: unknown;
}

export interface CapabilityDetail extends CapabilitySummary {
  code: string;
  tests: CapabilityTest[];
  panel?: import('./capability-panel').CapabilityPanelSpec;
  versions: CapabilitySummary[];
}

export interface CapabilityDefinition {
  id: string;
  name: string;
  description: string;
  code: string;
  tests: CapabilityTest[];
  expectedVersion?: number;
  panel?: import('./capability-panel').CapabilityPanelSpec;
}

export interface CapabilityManagement {
  id: string;
  action: 'enable' | 'disable' | 'rollback' | 'delete';
  expectedVersion: number;
  version?: number;
}

export interface CapabilityRun {
  id: string;
  input: unknown;
  version?: number;
}

export type SpaceRecordEntry = {
  key: string;
  name: string;
  version: number;
  at: number;
  input: Record<string, unknown>;
  preview: string;
};
export type SpaceRecordsResponse = { pinned: boolean; entries: SpaceRecordEntry[] };
export type SpaceRecordsArg = {
  id: string;
  version: number;
  action: 'list' | 'pin' | 'unpin' | 'save' | 'delete';
  key?: string;
  name?: string;
  input?: Record<string, unknown>;
};
