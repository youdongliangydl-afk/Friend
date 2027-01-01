export type WorkQuoteItem = {name: string; amountCents: number};

export type WorkQuoteSourceChoice = {
  id: string;
  title: string;
  detail?: string;
};

export type WorkQuoteIssue = {
  message: string;
  rows?: {label: string; value: string}[];
};

export type WorkQuoteCard = {version: string} & (
  | {state: 'working'}
  | {state: 'choose'; sources: WorkQuoteSourceChoice[]}
  | {state: 'needed'; issue: WorkQuoteIssue; canReplace: boolean}
  | {state: 'route'; account: string; scope: string; cost?: string; canConfirm: boolean}
  | {state: 'paused'; title: string; checked?: string; pending?: string; resume?: boolean}
  | {state: 'unknown'; name: string}
  | {state: 'mismatch'; currency: string; expectedCents: number; observedCents?: number; items: WorkQuoteItem[]}
  | {
    state: 'ready';
    file: {name: string; version: string};
    currency: string;
    totalCents: number;
    budgetCents: number;
    remainingCents: number;
    items?: WorkQuoteItem[];
    count: number;
    recovered?: boolean;
    previous?: {version: string; budgetCents: number; remainingCents: number};
  }
  | {state: 'cancelled'}
  | {state: 'unavailable'}
);

export type WorkQuoteAction = {version: string} & (
  | {op: 'select'; id: string}
  | {op: 'supply'; text: string}
  | {op: 'continue' | 'cancel' | 'check' | 'confirmRoute'}
  | {op: 'open'; fileVersion: string}
);
