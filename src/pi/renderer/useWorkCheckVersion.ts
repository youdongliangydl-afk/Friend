import { useEffect, useState } from 'react';
import type { Message, View } from '../shared';
import type { WorkCheckResult } from '../work-check-contract';
import { ordinaryWorkDisplay } from './work-preview-model';

const unknown: WorkCheckResult = { status: 'unconfirmed' };
type Request = { messageId: string; accept: (result: WorkCheckResult) => void };
const queue = new Map<string, Request[]>();

function checkVersion(sessionId: string, messageId: string, accept: Request['accept']) {
  const pending = queue.get(sessionId);
  const request = { messageId, accept };
  if (pending) {
    pending.push(request);
    return;
  }
  queue.set(sessionId, [request]);
  queueMicrotask(() => {
    const batch = queue.get(sessionId)!;
    queue.delete(sessionId);
    const messageIds = Array.from(new Set(batch.map(item => item.messageId))).slice(0, 20);
    const deliver = (results: Record<string, WorkCheckResult>) => {
      for (const item of batch) item.accept(results[item.messageId] ?? unknown);
    };
    if (!window.friendPi?.workChecks) return deliver({});
    void window.friendPi.workChecks({ sessionId, messageIds }).then(deliver, () => deliver({}));
  });
}

export function useWorkCheckVersion(view: View, message: Message | undefined, enabled = true) {
  const { session, messages } = view;
  const available = enabled && ordinaryWorkDisplay(session) && session.temporary === false &&
    message?.tool === 'run_tests' && !message.running && !message.priorWorkspace;
  const id = available && message.workTestReceipt ? message.id : undefined;
  const latest = messages.at(-1)?.id;
  const key = id && JSON.stringify([session.id, session.workspace, id, latest, session.status, message?.outcome]);
  const [checked, setChecked] = useState<{ key: string; result: WorkCheckResult }>();
  useEffect(() => {
    if (!key || !id) return;
    let alive = true;
    let reading = false;
    const refresh = () => {
      if (reading || document.visibilityState === 'hidden') return;
      reading = true;
      checkVersion(session.id, id, result => {
        reading = false;
        if (alive) setChecked({ key, result });
      });
    };
    const onFocus = () => {
      setChecked(undefined);
      refresh();
    };
    refresh();
    const timer = setInterval(refresh, 8000);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [id, key, session.id]);
  if (!available) return;
  if (!id) return unknown;
  return checked && checked.key === key ? checked.result : undefined;
}
