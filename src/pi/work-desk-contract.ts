import type { WorkLookupAction, WorkLookupCard } from './work-lookup-contract';
import type { WorkQuoteAction, WorkQuoteCard } from './work-quote-contract';
import type { QuoteWatchAction, QuoteWatchCard } from './quote-watch-contract';

export type WorkDeskRow<T> = {
  owner: string;
  request: string;
  at: number;
  text: string;
  summary: string;
  card: T;
};
export type WorkDeskInput = {
  owner: string;
  request: string;
  at: number;
  text: string;
  voice: boolean;
  voiceArgs?: Record<string, unknown>;
};

export type WorkDeskReply =
  | { kind: 'lookup'; row: WorkDeskRow<WorkLookupCard> }
  | { kind: 'quote'; row: WorkDeskRow<WorkQuoteCard>; watch?: QuoteWatchCard };
export type WorkDeskAction = { owner: string; request: string } & (
  | { kind: 'lookup'; action: WorkLookupAction }
  | { kind: 'quote'; action: WorkQuoteAction }
  | { kind: 'watch'; action: QuoteWatchAction }
);

export interface WorkDeskInputHandler {
  input(input: WorkDeskInput): boolean;
  pauseWindow(owner: string): void;
  refreshWindow(owner: string, verification: string): void;
}
