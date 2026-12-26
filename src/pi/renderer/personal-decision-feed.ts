import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PersonalBoardRequest, PersonalBoardResultFor, PersonalDecision } from '../personal-board-contract';
import { onHostChanged, personalTasksApi } from './personal-bridge';

type DecisionReadRequest = Extract<PersonalBoardRequest, { op: 'decisionCount' | 'decisions' }>;
type DecisionReadResult = PersonalBoardResultFor<DecisionReadRequest>;
export type DecisionFeedState =
  | { status: 'loading'; count?: number }
  | { status: 'unavailable'; retainedDecisions?: PersonalDecision[]; refreshing?: true }
  | { status: 'ready'; count: number; decisions?: PersonalDecision[]; refreshing?: true };

export type PersonalDecisionFeed = DecisionFeedState & { reload(): void };

const retryDelays = [300, 900];
const changeDelay = 160;

export function countPendingDecisions(decisions: readonly PersonalDecision[]): number {
  return decisions.filter((decision) => decision.state !== 'uncertain' || decision.canCheck).length;
}

function readDecisionState(op: DecisionReadRequest['op'], result: DecisionReadResult): DecisionFeedState {
  if (op === 'decisionCount') {
    if (result && 'count' in result && Number.isSafeInteger(result.count) && result.count >= 0)
      return { status: 'ready', count: result.count };
  } else if (result && 'decisions' in result && Array.isArray(result.decisions)) {
    const { decisions } = result;
    if (new Set(decisions.map(({ id }) => id)).size === decisions.length)
      return { status: 'ready', count: countPendingDecisions(decisions), decisions };
  }
  throw Error('待处理决定无法读取。');
}

/** Read only the active owner's current view. Repeated failures stop the automatic refresh until a manual reload. */
export function watchDecisionFeed({ request, read, subscribe, publish }: {
  request: DecisionReadRequest;
  read(request: DecisionReadRequest): Promise<DecisionReadResult>;
  subscribe(listener: () => void): () => void;
  publish(state: DecisionFeedState): void;
}) {
  let closed = false;
  let reading = false;
  let changedDuringRead = false;
  let failures = 0;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: DecisionFeedState | undefined;

  function update(next: DecisionFeedState) {
    state = next;
    publish(next);
  }

  function schedule(delay: number) {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, delay);
  }

  async function load() {
    if (closed || reading) return;
    reading = true;
    changedDuringRead = false;
    const version = generation;
    let retryDelay: number | undefined;
    try {
      const next = readDecisionState(request.op, await read(request));
      if (!closed && version === generation) {
        failures = 0;
        update(next);
      }
    } catch {
      if (!closed && version === generation) {
        retryDelay = retryDelays[failures++];
        const retained = state?.status === 'ready' ? state.decisions
          : state?.status === 'unavailable' ? state.retainedDecisions : undefined;
        update({ status: 'unavailable', ...(retained?.length && { retainedDecisions: retained }) });
      }
    } finally {
      reading = false;
      if (!closed) {
        if (version !== generation) void load();
        else if (retryDelay !== undefined) schedule(retryDelay);
        else if (changedDuringRead && failures <= retryDelays.length) schedule(changeDelay);
      }
    }
  }

  const unsubscribe = subscribe(() => {
    if (closed || failures > retryDelays.length) return;
    if (reading) changedDuringRead = true;
    else schedule(changeDelay);
  });
  void load();

  return {
    reload() {
      if (closed) return;
      generation++;
      failures = 0;
      clearTimeout(timer);
      timer = undefined;
      if ((state?.status === 'ready' && state.decisions?.length) ||
          (state?.status === 'unavailable' && state.retainedDecisions?.length))
        update({ ...state, refreshing: true });
      else update({ status: 'loading' });
      if (!reading) void load();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      unsubscribe();
    },
  };
}

export function usePersonalDecisionFeed(ownerId: string | undefined, showDetails: boolean): PersonalDecisionFeed {
  const owner = useMemo(() => ({ id: ownerId }), [ownerId]);
  const scope = useMemo(() => ({ owner, showDetails }), [owner, showDetails]);
  const [receipt, setReceipt] = useState<{ scope: typeof scope; state: DecisionFeedState }>();
  const reader = useRef<{ scope: typeof scope; reload(): void } | undefined>(undefined);

  useEffect(() => {
    const id = scope.owner.id;
    setReceipt((previous) => {
      if (previous?.scope.owner !== scope.owner) return undefined;
      if (previous.scope === scope) return previous;
      const count = previous.state.status === 'ready' ? previous.state.count : undefined;
      return { scope, state: { status: 'loading', count } };
    });
    if (!id) return;
    const watch = watchDecisionFeed({
      request: { op: scope.showDetails ? 'decisions' : 'decisionCount', ownerId: id },
      read: async (request) => {
        const api = personalTasksApi();
        if (!api) throw Error('待处理决定入口暂不可用。');
        return api(request);
      },
      subscribe: onHostChanged,
      publish: (state) => setReceipt({ scope, state }),
    });
    reader.current = { scope, reload: watch.reload };
    return () => {
      watch.close();
      reader.current = undefined;
    };
  }, [scope]);

  const reload = useCallback(() => {
    if (reader.current?.scope === scope) reader.current.reload();
  }, [scope]);

  if (receipt?.scope === scope) return { ...receipt.state, reload };
  // Switching between the count and the board may keep a recent count for this owner while the new read is pending.
  const count = receipt?.scope.owner === owner && receipt.state.status === 'ready' ? receipt.state.count : undefined;
  return { status: 'loading', count, reload };
}
