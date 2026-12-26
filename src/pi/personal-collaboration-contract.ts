export const collaborationKinds = {
  report: '进展报告',
  research: '资料调研',
  testing: '测试验收',
} as const;
export const collaborationLayouts = {
  'summary-first': '先给结论',
  chronological: '按时间顺序',
  table: '表格对照',
} as const;
export type CollaborationKind = keyof typeof collaborationKinds;
export type CollaborationLayout = keyof typeof collaborationLayouts;

export interface CollaborationSource {
  taskId: string;
  sessionId: string;
  runId: string;
  token: string;
  deliveryVersion?: number;
  matterId: string;
  matterTitle: string;
  executionTitle: string;
  role: string;
  workspace: string;
  at?: number;
}
export interface CollaborationTemplate {
  id: string;
  revision: number;
  kind: CollaborationKind;
  layout: CollaborationLayout;
  verify: boolean;
  enabled: boolean;
  source: CollaborationSource;
  lastRead?: { at: number; matterId?: string };
}
export interface CollaborationView {
  lastSeen: number | null;
  token: string;
  changes: {
    id: string;
    title: string;
    statusLabel: string;
    kind: 'new' | 'updated';
  }[];
  sources: CollaborationSource[];
  templates: CollaborationTemplate[];
}
export type CollaborationRequest =
  | { op: 'read'; ownerId: string }
  | { op: 'markSeen'; ownerId: string; token: string }
  | {
      op: 'create';
      ownerId: string;
      sourceTaskId: string;
      sourceRunId: string;
      sourceToken: string;
      kind: CollaborationKind;
      layout: CollaborationLayout;
      verify: boolean;
    }
  | {
      op: 'edit';
      ownerId: string;
      id: string;
      revision: number;
      layout: CollaborationLayout;
      verify: boolean;
    }
  | { op: 'setEnabled'; ownerId: string; id: string; revision: number; enabled: boolean };

export type CollaborationRecall =
  | { found: false }
  | {
      found: true;
      template: {
        kind: CollaborationKind;
        layout: CollaborationLayout;
        sections: readonly string[];
        checks: readonly string[];
        sourceMatterId: string;
        reason: string;
      };
    };
