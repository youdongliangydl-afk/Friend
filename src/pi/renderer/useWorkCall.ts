import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Session } from '../shared';
import type {
  WorkVoiceEvent,
  WorkVoiceRequest,
  WorkVoiceScope,
  WorkVoiceTarget,
} from '../work-voice-contract';

type Notice<T extends WorkVoiceEvent['type']> = Extract<WorkVoiceEvent, { type: T }>;
type Call = WorkVoiceTarget & { scope: WorkVoiceScope; since: number };
type Action = 'interrupt' | 'mute' | 'resume' | 'finish' | 'close' | 'offline' | 'online';
type Review = Pick<Notice<'review'>, 'turnId' | 'text'>;
const send = (request: WorkVoiceRequest) => window.friendPi.workVoice(request);
function targetOf({ sessionId, workspace, callId }: WorkVoiceTarget) {
  return { sessionId, workspace, callId };
}
const forget = (target: WorkVoiceTarget) => void send({ ...targetOf(target), op: 'close' }).catch(() => {});

// Do not share a transcript, a draft, or an audio subscription across workspaces.
// Only the host sends messages. The renderer projects receipts, never infers adoption.
export function useWorkCall(session: Session | undefined, checking: boolean) {
  const sessionId = session?.id,
    workspace = session?.workspace;
  const active = useRef<Call | undefined>(undefined);
  const [consent, ask] = useState<WorkVoiceScope>();
  const [call, connect] = useState<Call>();
  const [signal, show] = useState<Notice<'state'>>();
  const [review, update] = useState<Review>();
  const [receipt, acknowledge] = useState<Notice<'receipt'>>();
  const [locate, navigate] = useState<Notice<'locate'>>();
  const [record, bind] = useState<string>();
  const checkId = checking ? record : undefined;
  const [notice, tell] = useState<string>();
  const [posting, post] = useState(false);
  const lock = useRef(false);
  const selection = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (receipt?.status !== 'received') return;
    const id = setTimeout(() => acknowledge((old) => (old === receipt ? undefined : old)), 5000);
    return () => clearTimeout(id);
  }, [receipt]);

  function clear() {
    active.current = undefined;
    connect(undefined);
    show(undefined);
    update(undefined);
    lock.current = false;
    post(false);
  }
  useLayoutEffect(() => {
    clear();
    ask(undefined);
    acknowledge(undefined);
    tell(undefined);
    navigate(undefined);
    if (!sessionId || !workspace) return;
    const unbind = window.friendPi.workVoiceEvent((e) => {
      const current = active.current;
      if (
        !current ||
        e.callId !== current.callId ||
        e.sessionId !== sessionId ||
        current.workspace !== workspace
      )
        return;
      switch (e.type) {
        case 'state':
          if (e.mode === 'ended' || e.mode === 'error') {
            clear();
            if (!['已停止收音', '已挂断', '已放弃口述'].includes(e.label))
              tell([e.label, e.subtitle].filter(Boolean).join(' · '));
          } else show(e);
          break;
        case 'review':
          update({ turnId: e.turnId, text: e.text });
          tell(undefined);
          acknowledge(undefined);
          break;
        case 'receipt':
          acknowledge(e);
          update((old) => (old?.turnId === e.turnId ? undefined : old));
          break;
        case 'locate':
          if (e.checkId && selection.current === e.checkId) navigate(e);
          else tell('检查已变化，请重新定位。');
      }
    });
    const leave = () => {
      const c = active.current;
      if (c) forget(c);
      clear();
      ask(undefined);
    };
    const hide = () => {
      if (document.hidden) leave();
    };
    const network = () => {
      const c = active.current;
      if (c) void send({ ...targetOf(c), op: navigator.onLine ? 'online' : 'offline' }).catch(leave);
    };
    window.addEventListener('blur', leave);
    window.addEventListener('pagehide', leave);
    window.addEventListener('online', network);
    window.addEventListener('offline', network);
    document.addEventListener('visibilitychange', hide);
    return () => {
      unbind();
      window.removeEventListener('blur', leave);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('online', network);
      window.removeEventListener('offline', network);
      document.removeEventListener('visibilitychange', hide);
      if (active.current) forget(active.current);
      active.current = undefined;
    };
  }, [sessionId, workspace]);

  useLayoutEffect(() => {
    selection.current = checkId;
    navigate(undefined);
    ask((current) => (current === 'locate' ? undefined : current));
    void send(
      sessionId && workspace ? { op: 'select', sessionId, workspace, checkId } : { op: 'select' },
    ).catch(() => {});
  }, [sessionId, workspace, checkId]);

  const disconnected = signal?.mode === 'offline' || signal?.mode === 'reconnect';
  async function start() {
    if (!consent || !sessionId || !workspace || active.current || (consent === 'locate' && !checkId)) return;
    ask(undefined);
    tell(undefined);
    acknowledge(undefined);
    const c = { sessionId, workspace, scope: consent, callId: crypto.randomUUID(), since: Date.now() };
    active.current = c;
    connect(c);
    try {
      await send({ ...targetOf(c), scope: consent, op: 'start', checkId });
    } catch {
      if (active.current === c) {
        forget(c);
        clear();
        tell('无法开始语音，请核对当前会话和语音设置。');
      }
    }
  }

  async function action(op: Action) {
    const c = active.current;
    if (!c) return;
    if (op === 'close') {
      clear();
      forget(c);
      return;
    }
    try {
      await send({ ...targetOf(c), op });
    } catch {
      if (active.current === c) {
        forget(c);
        clear();
        tell('语音连接已断开，请重新开始。');
      }
    }
  }
  async function resolve(submit: boolean) {
    const c = active.current;
    if (!c || !review || disconnected || lock.current || (submit && !review.text.trim())) return;
    lock.current = true;
    post(true);
    tell(undefined);
    const { turnId, text } = review;
    try {
      await send(
        submit
          ? { ...targetOf(c), op: 'submit', turnId, text: text.trim() }
          : { ...targetOf(c), op: 'discard', turnId },
      );
      if (active.current === c) update((old) => (old?.turnId === turnId ? undefined : old));
    } catch {
      if (active.current === c) tell('调整未得到确认，请核对当前要求和待处理消息。');
    } finally {
      if (active.current === c) {
        lock.current = false;
        post(false);
      }
    }
  }
  if (!session) return;
  return {
    session,
    call,
    consent,
    signal,
    receipt,
    locate,
    checkId,
    bind,
    review,
    notice,
    posting: posting || disconnected,
    start,
    action,
    resolve,
    ask: (scope?: WorkVoiceScope) => {
      tell(undefined);
      ask(scope);
    },
    edit: (text: string) => update((old) => old && { ...old, text }),
    dismiss: () => {
      tell(undefined);
      acknowledge(undefined);
    },
    back: () => navigate(undefined),
  };
}
export type WorkCall = NonNullable<ReturnType<typeof useWorkCall>>;
