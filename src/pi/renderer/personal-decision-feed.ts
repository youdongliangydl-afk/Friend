import { useCallback, useEffect, useRef, useState } from 'react';
import type { PersonalBoardRequest, PersonalBoardResultMap } from '../personal-board-contract';
import { errorText, onHostChanged, personalTasksApi } from './personal-bridge';

type ReadOperation = 'decisionCount' | 'decisions';

export function useDecisionRead<Op extends ReadOperation>(op: Op, ownerId?: string) {
  const [view, setView] = useState<{ ownerId: string; result?: PersonalBoardResultMap[Op]; error?: string }>();
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    const read = ++sequence.current;
    const api = personalTasksApi();
    if (!ownerId || !api) return;
    try {
      const request = { op, ownerId } as Extract<PersonalBoardRequest, { op: Op }>;
      const result = await api(request);
      if (read === sequence.current) setView({ ownerId, result });
    } catch (error) {
      if (read === sequence.current) setView({ ownerId, error: errorText(error) });
    }
  }, [op, ownerId]);

  useEffect(() => {
    if (!ownerId) return;
    void reload();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onHostChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void reload();
      }, 160);
    });
    return () => {
      sequence.current++;
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [reload, ownerId]);

  return { ...(ownerId && view?.ownerId === ownerId ? view : undefined), reload };
}

export function usePendingDecisionCount(ownerId?: string): number {
  const { result } = useDecisionRead('decisionCount', ownerId);
  const count = result?.count;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
}
