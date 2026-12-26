/** Work receives only a projection of the wait and exact handles for a read-only lookup. */
export interface WaitStatus {
  id: string;
  policy: 'single' | 'any' | 'all' | 'spawn';
  state:
    | 'waiting'
    | 'pending'
    | 'timeout'
    | 'cancelled'
    | 'invalid'
    | 'ready'
    | 'interrupted'
    | 'received'
    | 'held'
    | 'summarizing';
  deadline?: number;
  authorized: boolean;
  /** Present only after main verifies both a recovered report receipt and its successful terminal answer. */
  recovered?: { cancelledEntry: string; replyEntry: string };
  /** Main received the report, but no verified final answer followed. This never grants another attempt. */
  summaryIncomplete?: true;
  targets: {
    child: string;
    request: string;
    title: string;
    state: 'running' | 'pending' | 'ready' | 'failed' | 'interrupted' | 'received' | 'invalid';
    readable: boolean;
  }[];
}

export interface WaitResultInput {
  id: string;
  waitId: string;
  child: string;
  request: string;
  offset?: number;
}

export interface WaitPeek {
  status: 'idle' | 'failed' | 'interrupted';
  text: string;
  next?: number;
}
