import type { MaterialSummary } from './contracts';

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
}

export type ComposerMaterial = MaterialSummary & { id: string };
