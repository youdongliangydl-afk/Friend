export type QuoteWatchStage = 'ready' | 'setup' | 'scheduled' | 'checking' | 'unstable' | 'paused' |
  'revoked' | 'triggered' | 'expired' | 'ended';

export interface QuoteWatchLine {
  label: string;
  amountMinor: number;
}

export interface QuoteWatchCard {
  stage: QuoteWatchStage;
  token: string;
  budgetMinor: number;
  source?: string;
  sourceSelected?: boolean;
  canSkip?: boolean;
  deadline?: number;
  nextAt?: number;
  checked?: { at: number; totalMinor: number };
  offline?: { from: number; to: number };
  stoppedAt?: number;
  unavailable?: 'changing' | 'format';
  trigger?: {
    at: number;
    previousTotalMinor: number;
    totalMinor: number;
    overMinor: number;
    increases: { label: string; fromMinor?: number; toMinor: number }[];
  };
}

export type QuoteWatchAction = {
  token: string;
} & (
  { op: 'start' | 'pick' | 'dismiss' | 'skip' | 'pause' | 'resume' | 'end' | 'revoke' | 'reauthorize' } |
  { op: 'confirm'; budgetMinor: number; deadline: number } |
  { op: 'budget'; budgetMinor: number }
);
