import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Session } from '../shared';
import { adjustmentReview, expiredConsent } from './voice-review';
import type {
  WorkVoiceEvent,
  WorkVoiceRequest,
  WorkVoiceScope,
  WorkVoiceTarget,
} from '../work-voice-contract';

type Notice<T extends WorkVoiceEvent['type']> = Extract<WorkVoiceEvent, { type: T }>;
type Call = WorkVoiceTarget & { scope: WorkVoiceScope; since: number };
type Action = 'interrupt' | 'mute' | 'resume' | 'finish' | 'close' | 'offline' | 'online';
type Review = Pick<Notice<'review'>, 'turnId' | 'text' | 'highlights'> & {blocked?:boolean};
const send = (request: WorkVoiceRequest) => window.friendPi.workVoice(request);
function targetOf({ sessionId, workspace, callId }: WorkVoiceTarget) {
  return { sessionId, workspace, callId };
}
const forget = (target: WorkVoiceTarget) => void send({ ...targetOf(target), op: 'close' }).catch(() => {});

type Receipt = Notice<'receipt'> & {excerpt?:string};
type Unconfirmed = Pick<Receipt, 'requestId' | 'turnId' | 'callId'> & { excerpt?: string };

// A receipt can follow the next utterance or the user's dismissal. Only
// dispatch of an explicitly submitted review, or the first queue receipt
// during a new dictation, can open a display window. A later status cannot.
export function workReceiptTracker() {
  const turns = new Map<string, { requestId?: string; status?: Receipt['status']; excerpt?: string }>();
  const requests = new Map<string, string>();
  let visible: string | undefined;
  let dictating = false;

  function retire(listening = false) {
    visible = undefined;
    dictating = listening;
  }
  return {
    retire,
    submit(turnId: string, text: string) {
      retire();
      turns.set(turnId, { excerpt: text.trim().slice(0, 80) });
      visible = turnId;
    },
    revise(requestId:string, text:string) {
      const owner=requests.get(requestId);
      const turn=owner && turns.get(owner);
      if(turn && turn.requestId===requestId && turn.status==='queued') turn.excerpt=text.trim().slice(0,80);
    },
    accept(e: Receipt) {
      const { requestId, turnId, status } = e;
      if (!turnId || !requestId) return;
      const owner = requests.get(requestId);
      let turn = turns.get(turnId);
      if ((owner && owner !== turnId) || (turn?.requestId && turn.requestId !== requestId)) return;
      if (!turn) {
        turn = {};
        turns.set(turnId, turn);
        // Questions go directly to the host, with no review event. Never
        // match an unbound success to a partial transcript by its text.
        if (dictating && status === 'queued') {
          visible = turnId;
          dictating = false;
        }
      }
      if (
        turn.status === status ||
        turn.status === 'unknown' ||
        (turn.status === 'received' && status === 'queued')
      )
        return;
      turn.requestId = requestId;
      turn.status = status;
      requests.set(requestId, turnId);
      if (status === 'unknown')
        return { visible: visible === turnId, issue: { requestId, turnId, excerpt: turn.excerpt } };
      if (visible === turnId) return { visible: true, excerpt:turn.excerpt };
    },
  };
}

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
  const [receipt, acknowledge] = useState<Receipt>();
  const withdrawn = useRef(new Set<string>());
  const [tracker] = useState(() => ({ current: workReceiptTracker() }));
  // Keep uncertain deliveries independently of the live call banner. Only
  // the original request owns them, even when the next utterance is local.
  const [unconfirmed, warn] = useState<Unconfirmed[]>([]);
  function retire(dictating = false) {
    tracker.current.retire(dictating);
    acknowledge(undefined);
  }
  const [locate, navigate] = useState<Notice<'locate'>>();
  const [record, bind] = useState<string>();
  const checkId = checking ? record : undefined;
  const [notice, tell] = useState<string | { kind:'expired' }>();
  const [posting, post] = useState(false);
  const lock = useRef(false);
  const selection = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (receipt?.status !== 'received') return;
    const id = setTimeout(() => acknowledge((old) => (old === receipt ? undefined : old)), 5000);
    return () => clearTimeout(id);
  }, [receipt]);

  useLayoutEffect(() => {
    if (expiredConsent(consent,session)) {
      ask(undefined);
      tell({ kind:'expired' });
    } else if (session && !expiredConsent('steer',session)) {
      // Do not leave the previous task's closure banner on a new run.
      tell(previous=>typeof previous==='object' ? undefined : previous);
    }
  }, [session?.status,consent]);

  function clear(keepReceipt=false) {
    active.current = undefined;
    tracker.current = workReceiptTracker();
    if (!keepReceipt) retire();
    connect(undefined);
    show(undefined);
    update(undefined);
    lock.current = false;
    post(false);
  }
  useLayoutEffect(() => {
    clear();
    ask(undefined);
    warn([]);
    withdrawn.current.clear();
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
          if (e.mode === 'transcribing') retire(true);
          else if (['starting', 'muted', 'offline', 'reconnect', 'ending'].includes(e.mode)) retire();
          if (e.mode === 'ended' || e.mode === 'error') {
            clear(e.mode==='ended' && e.label==='已停止收音');
            if (!['已停止收音', '已挂断', '已放弃口述'].includes(e.label))
              tell([e.label, e.subtitle].filter(Boolean).join(' · '));
          } else show(e);
          break;
        case 'submitted':
          tracker.current.submit(e.turnId,e.text);
          break;
        case 'discarded':
          update(old=>old?.turnId===e.turnId?undefined:old);
          break;
        case 'review':
          update({ turnId: e.turnId, text: e.text, highlights:e.highlights, blocked:e.blocked });
          tell(undefined);
          retire();
          break;
        case 'receipt': {
          if (withdrawn.current.has(e.requestId)) return;
          update(old => old?.turnId===e.turnId ? undefined : old);
          const result = tracker.current.accept(e);
          if (result?.issue) {
            const issue = {...result.issue,callId:e.callId};
            warn((old) => old.some(i=>i.requestId===issue.requestId)?old:[...old, issue]);
          }
          if (result?.visible) {
            acknowledge(e.status === 'unknown' ? undefined : {...e,excerpt:result.excerpt});
          }
          break;
        }
        case 'locate':
          retire();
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
      retire();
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
    if (!consent || expiredConsent(consent,session) || !sessionId || !workspace || active.current || (consent === 'locate' && !checkId)) return;
    ask(undefined);
    tell(undefined);
    retire();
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
    if (op === 'mute' || op === 'resume') retire();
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
  async function editing(begin:boolean) {
    const c=active.current;
    if(!c || !review || lock.current || disconnected)return;
    const {turnId,text}=review;
    lock.current=true;
    post(true);
    try {
      await send(begin ? {...targetOf(c),op:'editing',turnId} : {...targetOf(c),op:'verify',turnId,text:text.trim()});
      if(!begin && active.current===c)
        update(old=>old?.turnId===turnId ? {...old,blocked:false} : old);
    } catch {
      if(active.current===c)
        update(old=>old?.turnId===turnId ? {...old,blocked:true} : old);
    } finally {
      if(active.current===c){lock.current=false;post(false)}
    }
  }
  async function resolve(submit: boolean) {
    const c = active.current;
    if (!c || !review || disconnected || lock.current || (submit && (review.blocked || adjustmentReview(review.text).blocked))) return;
    lock.current = true;
    post(true);
    tell(undefined);
    const { turnId, text } = review;
    if (submit) tracker.current.submit(turnId, text);
    try {
      await send(
        submit
          ? { ...targetOf(c), op: 'submit', turnId, text: text.trim() }
          : { ...targetOf(c), op: 'discard', turnId },
      );
      if (active.current === c) update((old) => (old?.turnId === turnId ? undefined : old));
    } catch {
      if (active.current === c) {
        retire();
        tell('调整未得到确认，请核对当前要求和待处理消息。');
      }
    } finally {
      if (active.current === c) {
        lock.current = false;
        post(false);
      }
    }
  }
  async function recheck(owner:Unconfirmed) {
    if (!sessionId || !workspace) return 'unknown' as const;
    const {callId,requestId,turnId}=owner;
    try {
      const status=await send({op:'recheck',callId,requestId,turnId,sessionId,workspace});
      return status || 'unknown';
    } catch { return 'unknown' as const; }
  }
  // One-shot adjustment ends capture before the queue can acknowledge.
  // Re-read only its own handle, never infer success from a disappearing row.
  useEffect(()=>{
    if (call || !receipt || receipt.status!=='queued') return;
    let live=true;
    let timer:number;
    const read=async()=>{
      const status=await recheck(receipt);
      if (!live || withdrawn.current.has(receipt.requestId)) return;
      if (status==='queued') {timer=window.setTimeout(read,2500);return}
      acknowledge(old=>old===receipt && status==='received'?{...old,status}:old===receipt?undefined:old);
      if (status==='unknown') warn(old=>old.some(i=>i.requestId===receipt.requestId)?old:[...old,receipt]);
    };
    timer=window.setTimeout(read,750);
    return ()=>{live=false;window.clearTimeout(timer)};
  },[call,receipt,sessionId,workspace]);
  if (!session) return;
  return {
    session,
    call,
    consent,
    signal,
    receipt,
    unconfirmed,
    recheck,
    revised:(requestId:string,text:string)=>{
      tracker.current.revise(requestId,text);
      const excerpt=text.trim().slice(0,80);
      acknowledge(old=>old?.requestId===requestId?{...old,excerpt}:old);
      warn(old=>old.map(i=>i.requestId===requestId?{...i,excerpt}:i));
    },
    withdraw: (requestId:string) => {
      withdrawn.current.add(requestId);
      acknowledge(old=>old?.requestId===requestId?undefined:old);
      warn(old=>old.filter(item=>item.requestId!==requestId));
    },
    dismissIssue: (issue: Unconfirmed) => warn((old) => old.filter((item) => item !== issue)),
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
      retire();
      tell(undefined);
      ask(scope);
    },
    editing,
    edit: (text: string) => update((old) => old && { ...old, text, highlights:undefined, blocked:undefined }),
    dismiss: () => {
      tell(undefined);
      retire();
    },
    back: () => navigate(undefined),
  };
}
export type WorkCall = NonNullable<ReturnType<typeof useWorkCall>>;
