import type {DatabaseSync} from 'node:sqlite';
import type {WorkQuoteSourceChoice} from './work-quote-contract';

/** A live source offered by a trusted Personal read path. No renderer-supplied paths. */
export type QuoteSource = WorkQuoteSourceChoice & {version: string};

export type QuoteWindowPage = {current: number; total: number};

export type QuoteWindow = {
  request?: string; target?: string; verifiedRows?: readonly string[]; page?: QuoteWindowPage;
} & (
  | {state: 'read'; version: string; text: string}
  | {state: 'paused'; checked?: string; pending?: string}
  | {state: 'route'; account: string; scope: string; cost?: string}
);

export type QuoteSourceRead =
  | {state: 'read'; text: string}
  | Exclude<QuoteWindow, {state: 'read'}>
  | {state: 'unavailable'};

export type WorkQuoteHost = {
  db: DatabaseSync;
  directory: string;
  current(owner: string): boolean;
  changed(owner: string): void;
  sources?(owner: string, title?: string, request?: string): readonly QuoteSource[];
  sourceCurrent?(owner: string, source: QuoteSource, request: string): boolean;
  read?(owner: string, source: QuoteSource, request: string): Promise<QuoteSourceRead>;
  quoteWindow?(owner: string): QuoteWindow | undefined;
  checkWindow?(owner: string, verification: string): void | Promise<void>;
  reviewRoute?(owner: string): void | Promise<void>;
  open(path: string): Promise<void>;
};
