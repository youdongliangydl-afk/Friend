/** Owner-only read model. No absolute workspace path, command, run ID or permission is exposed. */
export interface PersonalContinuityView {
  id: string;
  token: string;
  matterId: string;
  project: string;
  title: string;
  at: number;
  expiresAt: number;
  status: 'proposed' | 'scheduled' | 'completed' | 'revoked' | 'expired' | 'blocked' | 'dismissed';
  sources: { path: string; label: string; basis: string; previousPath?: string }[];
  comparisons: PersonalComparison[];
  /** Present on terminal plans. Partial/missing data never means the earlier value applies. */
  summary?: string;
}

export interface PersonalComparison {
  label: string;
  path: string;
  status: 'comparable' | 'new' | 'missing' | 'incomparable' | 'unchanged';
  detail: string;
  previous?: number;
  current?: number;
  delta?: number;
}

export interface PersonalContinuityRequest {
  op: 'confirm' | 'revoke' | 'dismiss';
  ownerId: string;
  id: string;
  token: string;
}

/** Current change scope only. File names are projected from visible receipts;
 * inclusion here does not certify delivery. */
export interface PersonalRevisionView {
  matterId: string;
  revision: number;
  retained: string[];
  affected: string[];
  excluded: string[];
  priority: string[];
}
