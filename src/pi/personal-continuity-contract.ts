export interface PersonalCondition {
  operator: 'gt' | 'gte' | 'lt' | 'lte';
  threshold: number;
}
/** Owner-only read model. No absolute workspace path, command, run ID or permission is exposed. */
export interface PersonalContinuityView {
  id: string;
  token: string;
  matterId: string;
  project: string;
  taskTitle?: string;
  title: string;
  /** Stable position of the original review card, absent on legacy plans. */
  createdAt?: number;
  at: number;
  expiresAt: number;
  repeatMinutes?: number;
  condition?: PersonalCondition;
  nextAt?: number;
  checkedAt?: number;
  triggeredAt?: number;
  read?: boolean;
  status: 'proposed' | 'scheduled' | 'completed' | 'revoked' | 'expired' | 'blocked' | 'dismissed';
  sources: { path: string; label: string; basis: string; previousPath?: string }[];
  comparisons: PersonalComparison[];
  /** Last checked result or terminal outcome. Partial/missing data never means the earlier value applies. */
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

export type PersonalContinuityRequest = {
  ownerId: string;
  id: string;
  token: string;
} & ({op:'confirm' | 'revoke' | 'dismiss' | 'ack'} | {op:'edit';condition:PersonalCondition});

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
