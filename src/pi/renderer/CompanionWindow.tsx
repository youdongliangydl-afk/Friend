import { VoiceClock } from './VoiceClock';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import {
  companionDraftLimit, companionShortcut, companionWindowModes, type CompanionWindowBridge, type CompanionWindowChoice,
  type CompanionWindowCommand, type CompanionWindowMode, type CompanionWindowView,
  type OverlayOperation,
} from '../companion-window-contract';
import type { VoiceSignal } from '../personal-voice-contract';
import { Icon as FriendIcon, type IconName } from '../../renderer/Icons';
import { desktopPrefs } from '../preferences';
import { applyAppearance } from './Appearance';
import { FriendMark } from './FriendMark';
import { DoroVoice } from './DoroVoice';
import { DictationDraft } from './dictation-draft';
import { OverlayReference } from './OverlayReference';
import { voicePrefix } from '../personal-voice-contract';
import { VoiceCaption } from './VoiceCaption';
import { canViewOnce, DesktopScope, grantSummary, permissionDeadline, usePermissionExpired } from './DesktopScope';
import { TicketPermission, TicketResult, TicketReview } from './FreefallTicket';
import { VoicePrompt } from './VoicePrompt';
import { VoiceApprovalCard, useCallApproval } from './VoiceApprovalCard';
import './companion-window.css';

const icons = {
  main: 'M14 3h7v7m0-7L11 13m7-1v8H4V6h8',
  close: 'm6 6 12 12M6 18 18 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  wave: 'M3 10v4M7.5 5v14M12 2v20M16.5 6v12M21 9v6',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-4 0h8',
  muted: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-4 0h8M2 2l20 20',
  end: 'M2 16v-2q0-5 10-5t10 5v2l-5 1-2-4q-3-1-6 0l-2 4z',
} as const;
const choiceIcons: Record<CompanionWindowMode, IconName> = {
  window: 'workbench', file: 'folder', work: 'chat', matter: 'plan',
};
function Icon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

const choicesLabel: Record<CompanionWindowMode, string> = { window: '窗口', file: '文件', work: 'Work 会话', matter: '事项' };
const shortcutGlyphs: Record<string, string> = { Alt: '⌥', Shift: '⇧', Control: '⌃', Command: '⌘' };
function shortcutLabel(shortcut: string) {
  const parts = shortcut.split('+');
  return parts.slice(0, -1).map(part => shortcutGlyphs[part] ?? part).join('') + ' ' + (parts.at(-1) ?? '');
}

function displayError(error: unknown) {
  return error instanceof Error && error.message ? (error.message.split('Error: ').at(-1) || error.message).slice(0, 140) : '当前操作暂不可用，请重试。';
}

type WindowRequest = Exclude<CompanionWindowCommand, { op: 'view' }>;
type Request = WindowRequest extends infer T ? T extends WindowRequest ? Omit<T, 'generation'> : never : never;
type VoiceState = Extract<VoiceSignal, { type: 'state' }>;
type Observer = { ownerId: string; token: string; generation: number };
type CallIdentity = Observer & { observer:string };
type Picker = { kind: CompanionWindowMode; choices: CompanionWindowChoice[]; selected?: string };
const emptyView: CompanionWindowView = { open: false, generation: -1, shortcut: companionShortcut, draft: '', messages: [] };

function ReferencePicker({ picker, busy, selectKind, select, choose, cancel, error }: {
  picker: Picker; busy: boolean; selectKind: (kind: CompanionWindowMode) => void; select: (id: string) => void;
  choose: () => void; cancel: () => void; error: string;
}) {
  return <section className="companion-overlay-picker" aria-label="选择引用">
    <div className="companion-overlay-tabs" aria-label="引用类型">
      {companionWindowModes.map(kind => <button key={kind} type="button" aria-pressed={kind === picker.kind} onClick={() => selectKind(kind)}>
        <FriendIcon name={choiceIcons[kind]} size={16} />{choicesLabel[kind]}
      </button>)}
    </div>
    <div className="companion-overlay-choices" aria-busy={busy}>
      {picker.choices.map(choice => <button type="button" className="companion-overlay-choice" key={choice.id}
        aria-pressed={picker.selected === choice.id} onClick={() => select(choice.id)}>
        <span className="companion-overlay-choice-icon"><FriendIcon name={picker.kind === 'window' ? 'file' : choiceIcons[picker.kind]} size={19} /></span>
        <span className="companion-overlay-choice-text"><strong>{choice.title}</strong>{choice.detail && <small>{choice.detail}</small>}</span>
        <span className="companion-overlay-choice-selected">{picker.selected === choice.id && <FriendIcon name="check" size={13} />}</span>
      </button>)}
      {busy && !picker.choices.length ? <p className="companion-overlay-empty">正在查找{choicesLabel[picker.kind]}…</p> :
        !picker.choices.length && picker.kind !== 'file' && <p className="companion-overlay-empty">{
          picker.kind === 'window' ? '无可用窗口，请检查应用感知权限。' : `无可引用的${choicesLabel[picker.kind]}。`
        }</p>}
    </div>
    {error && <p className="companion-overlay-error" role="alert">{error}</p>}
    <footer className="companion-overlay-picker-footer">
      {picker.kind === 'window' && <small>窗口文字</small>}
      <button type="button" className="companion-overlay-secondary" onClick={cancel}>取消</button>
      <button type="button" className="companion-overlay-primary" onClick={choose} disabled={busy || (picker.kind !== 'file' && !picker.selected)}>
        {picker.kind === 'file' ? '选择文件' : '添加引用'}
      </button>
    </footer>
  </section>;
}

const waveHeights = [6, 9, 15, 11, 20, 25, 18, 11, 23, 30, 14, 11, 23, 26, 13, 9, 15, 5];
function CallPanel({ state, startAt, controls, marker, manual, review, approval }: {
  state: VoiceState; startAt: number; controls: ReactNode; marker: RefObject<HTMLSpanElement | null>;
  manual: string; review: ReactNode; approval?: ReactNode;
}) {
  const transcribing = state.mode === 'transcribing';
  const caption = state.subtitle || (transcribing ? '正在转写…' : '');
  return <section className="companion-overlay-call" aria-label="持续语音" data-mode={state.mode}>
    <div className="companion-overlay-call-controls">
      <span className="companion-overlay-meter" ref={marker} aria-hidden="true">
        {waveHeights.map((height, index) => <i key={index} style={{ height }} />)}
      </span>
      <strong>{approval && state.mode !== 'transcribing' && state.label !== '请再说一次' ? '等你确认' : state.mode === 'listening' ? '通话中' : state.label}</strong><VoiceClock startedAt={startAt}/>
      {controls}
    </div>
    {!approval && manual ? <div className="companion-overlay-caption">
      <div>{manual}</div>{review}
    </div> : caption && (!approval || transcribing) && <div className="companion-overlay-caption">
      <VoiceCaption text={caption} transcribing={transcribing} speaking={state.mode === 'speaking'} />
    </div>}
    {approval}
  </section>;
}

type Decision = 'reviewOperation' | 'allowOperation' | 'allowPerception' | 'stopOperation' | 'revokeSession';

// Most approvals stay beside the original user message. Only show the short
// approval when the host has classified the full action as reviewable here.
function OverlayReview({ operation, decide }: { operation:OverlayOperation; decide:(op:Decision) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const expired = usePermissionExpired(operation.expiresAt);
  const viewing = operation.perceptionOnly;
  const direct = viewing ? canViewOnce(operation) : operation.allowOnce && !operation.uncertain &&
    !operation.allowSensitive && !!operation.app && !!operation.action && !!operation.scopeLabel && !!operation.expiresAt && !expired;
  async function respond(op: Decision) {
    if (busy) return;
    if ((op === 'allowOperation' || op === 'allowPerception') &&
        (!direct || !document.hasFocus() || Date.now() >= operation.expiresAt!)) return;
    setBusy(true);
    try { await decide(op); }
    finally { setBusy(false); }
  }
  return <section className="companion-operation-review" aria-label={viewing ? '屏幕感知请求' : '前台操作请求'}>
    <div className="companion-operation-scope">
      <div><bdi>{operation.app}</bdi>{operation.title && <> · <bdi>{operation.title}</bdi></>}</div>
      {!viewing && operation.action && <div>{operation.action}
        {direct && operation.input && <>　<bdi>{operation.input}</bdi></>}</div>}
      <DesktopScope activity={operation}/>
      {(expired || viewing && !direct) && <small role="status">{expired ? '请求已到期' : '读取范围或去向不明'}</small>}
    </div>
    <div className="companion-operation-actions">
      <button type="button" disabled={busy} onClick={() => void respond('stopOperation')}>{viewing ? '拒绝' : '取消操作'}</button>
      <button type="button" disabled={busy} onClick={() => void respond('reviewOperation')}>回主对话核对</button>
      {direct && <button type="button" className="companion-overlay-primary" disabled={busy}
        onClick={() => void respond(viewing ? 'allowPerception' : 'allowOperation')}>{viewing ? '允许看一次' : '仅允许本次'}</button>}
    </div>
  </section>;
}

function CompanionOverlay({ bridge }: { bridge: CompanionWindowBridge }) {
  const [view, setView] = useState(emptyView);
  const latest = useRef(emptyView);
  const [draft, setDraft] = useState('');
  const draftValue = useRef('');
  const [dictations] = useState(()=>new DictationDraft());
  const draftWrite = useRef<Promise<unknown>>(Promise.resolve());
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState('');
  const [sending, setSending] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [picking, setPicking] = useState(false);
  const pickerToken = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const viewToken = useRef(0);
  const call = useRef<CallIdentity | undefined>(undefined);
  const observer = useRef<Observer | undefined>(undefined);
  const [voice, setVoice] = useState<VoiceState>();
  const {approval, setApproval, error:decisionError, approvalError} = useCallApproval();
  const [notice, setNotice] = useState(false);
  const [includeReference, setIncludeReference] = useState(false);
  const [manual, setManual] = useState('');
  const [startAt, setStartAt] = useState(0);
  const meter = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<'add'|'dictate'>();
  const [dictating, setDictating] = useState(false);
  const [historyBefore, setHistoryBefore] = useState<Set<string>>();
  const [details, setDetails] = useState(false);
  const [privatePause, setPrivatePause] = useState(false);

  // The overlay has its own renderer partition. Its first visible frame uses
  // the same palette and font preferences as the main window.
  useLayoutEffect(() => {
    if (!view.open) return;
    const prefs = desktopPrefs({ desktop: view.appearance });
    const sync = () => applyAppearance(prefs);
    sync();
    if (prefs.theme !== 'system') return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [view.open, view.appearance]);

  function apply(next: CompanionWindowView) {
    if (next.generation < latest.current.generation || (next.privacyRevision ?? 0) < (latest.current.privacyRevision ?? 0)) return;
    if (next.privacyRevision !== latest.current.privacyRevision) {
      if (call.current) setPrivatePause(true);
      setApproval(undefined);
      setDetails(false);
      setMode(undefined);
      pickerToken.current++;
      setPicker(undefined);
      setPicking(false);
      setNotice(false);
      setIncludeReference(false);
    }
    if (next.generation !== latest.current.generation || next.open !== latest.current.open) {
      setHistoryBefore(undefined);
      setMode(undefined);
      setDetails(false);
      setPrivatePause(false);
      dictations.restore(next.draft,next.dictationIds);
      draftValue.current = next.draft;
      setDraft(next.draft);
      draftWrite.current = Promise.resolve();
      setError('');
      setPicker(undefined);
      setPicking(false);
      setSending(false);
      setRemoved('');
      setNotice(false);
      setVoice(undefined);
      setApproval(undefined);
      setManual('');
      call.current = undefined;
      pickerToken.current++;
      following.current = true;
    }
    const wasPrivate = latest.current.operation?.phase === 'private' || latest.current.operation?.phase === 'checking';
    if (wasPrivate && next.operation?.phase !== 'private' && next.operation?.phase !== 'checking') {
      dictations.restore(next.draft,next.dictationIds);
      draftValue.current = next.draft;
      setDraft(next.draft);
    }
    if (latest.current.operation?.token !== next.operation?.token) setDetails(false);
    if (next.reference) setRemoved('');
    latest.current = next;
    setView(next);
  }

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      const token = ++viewToken.current;
      void bridge.command({ op: 'view' }).then(({ view }) => {
        if (mounted && token === viewToken.current) { apply(view); observe(); }
      }).catch(error => { if (mounted) setError(displayError(error)); });
    };
    const observe = () => {
      const {open, owner, generation} = latest.current;
      const wanted = mounted && open && owner && !document.hidden;
      if (observer.current && (!wanted || observer.current.ownerId !== owner || observer.current.generation !== generation)) {
        const ticket = observer.current;
        observer.current = undefined;
        call.current = undefined;
        if (mounted) { setVoice(undefined); setApproval(undefined); setManual(''); }
        void bridge.personalVoice({...ticket, op:'detach'}).catch(() => {});
      }
      if (!wanted || observer.current) return;
      const ticket = observer.current = {ownerId: owner, generation, token: crypto.randomUUID()};
      void bridge.personalVoice({...ticket, op:'observe'}).catch(() => {});
    };
    const signal = (event: VoiceSignal) => {
      if (event.type === 'joined') {
        const ticket = observer.current;
        if (!ticket || ticket.ownerId !== event.ownerId || ticket.token !== event.observer ||
            ticket.generation !== latest.current.generation || !latest.current.open) return;
        if (call.current?.token !== event.token) {
          call.current = {ownerId:event.ownerId, token:event.token, generation:ticket.generation, observer:ticket.token};
          setManual('');
          setApproval(undefined);
        }
        setNotice(false);
        setError('');
        setStartAt(event.startedAt);
        return;
      }
      const identity = call.current;
      if (!identity || event.ownerId !== identity.ownerId || event.token !== identity.token) return;
      switch (event.type) {
        case 'state':
          setVoice(event);
          // A resume from either view ends the same private pause. The native
          // activity still hides sensitive content until its own check clears.
          if (event.mode==='listening' || event.mode==='transcribing' ||
              event.mode==='waiting' || event.mode==='speaking') setPrivatePause(false);
          if (['muted','offline','reconnect','ending','ended','error'].includes(event.mode)) setApproval(undefined);
          if (event.mode === 'ended' || event.mode === 'error') {
            call.current = undefined;
            setPrivatePause(false);
            setManual('');
          }
          break;
        case 'approval':
          setApproval(event.approval);
          if (event.approval) setManual('');
          break;
        case 'manual': setManual(event.text ?? ''); break;
        case 'level': meter.current?.style.setProperty('--companion-voice-level', String(.36 + Math.min(event.level, 1) * .64)); break;
        case 'navigate':
          void bridge.personalVoice({ ...identity, op: 'navigated', ticket: event.ticket, result: 'missing' }).catch(() => {});
          break;
      }
    };
    const removeChange = bridge.onChange(refresh);
    const removeVoice = bridge.voiceEvent(signal);
    const offline = () => { const identity = call.current; if (identity) void bridge.personalVoice({ ...identity, op: 'offline' }).catch(() => {}); };
    const online = () => { const identity = call.current; if (identity) void bridge.personalVoice({ ...identity, op: 'online' }).catch(() => {}); };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', observe);
    window.addEventListener('pageshow', observe);
    refresh();
    return () => {
      mounted = false;
      observe();
      removeChange();
      removeVoice();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', observe);
      window.removeEventListener('pageshow', observe);
    };
  }, [bridge]);

  const active = !!voice && voice.mode !== 'ended' && voice.mode !== 'error';
  const {operation, session, ticketPermission} = view;
  const ticket = operation?.ticket;
  const sessionExpired = usePermissionExpired(session?.expiresAt);
  const deadline = permissionDeadline(session?.expiresAt);
  const quiet = operation?.phase === 'private' || operation?.phase === 'checking';
  const operating = operation?.phase === 'active' || operation?.phase === 'stopping';
  const compact = quiet || (active && privatePause) || operating;
  const layout = compact ? 'compact' : active ? 'voice' : notice || ticket ? 'call' : 'editor';
  useLayoutEffect(() => {
    const root = panel.current;
    if (!view.open || !root) return;
    let last = 0, scale = 0;
    const fit = () => {
      const measured = root.getBoundingClientRect().height;
      const height = layout === 'voice' ? measured : Math.ceil(measured);
      if ((last === height && scale === window.devicePixelRatio) || height <= 0) return;
      last = height;
      scale = window.devicePixelRatio;
      void bridge.command({op:'resize', generation:view.generation, layout, height}).catch(() => {});
    };
    const observer = new ResizeObserver(fit);
    observer.observe(root);
    fit();
    if (layout === 'voice') window.addEventListener('resize', fit);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [view.open, view.generation, bridge, layout]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = '0px';
    node.style.height = Math.min(node.scrollHeight, 158) + 'px';
  }, [draft, picker, mode, active, compact, notice, view.open]);
  useLayoutEffect(() => {
    if (!view.open || active || notice || picker || mode || compact) return;
    input.current?.focus({ preventScroll: true });
  }, [view.open, view.generation, active, notice, !!picker, mode, compact]);
  useLayoutEffect(() => {
    if (following.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [view.messages, view.generation, active, !!picker]);

  async function request(action: Request) {
    const generation = latest.current.generation;
    const result = await bridge.command({ ...action, generation });
    if (latest.current.generation === generation) {
      viewToken.current++;
      apply(result.view);
    }
    return result;
  }

  function saveDraft(text: string) {
    const generation = latest.current.generation;
    draftValue.current = text;
    setDraft(text);
    dictations.edit(text);
    const write = bridge.command({ op: 'draft', generation, text, ...dictations.snapshot() });
    draftWrite.current = write;
    void write.catch(error => { if (latest.current.generation === generation && latest.current.open) setError(displayError(error)); });
  }

  async function send() {
    const { generation, reference } = latest.current;
    const text = draftValue.current;
    const source = dictations.snapshot();
    const attachmentIds = latest.current.attachments?.map(file => file.id) ?? [];
    if (sending || dictating || picking || (!text.trim() && !attachmentIds.length)) return;
    setSending(true);
    setError('');
    try {
      await draftWrite.current;
      if (generation !== latest.current.generation || !latest.current.open) return;
      const before = new Set(latest.current.messages.map(m => m.id));
      const result = await request({ op: 'send', text, ...source, attachmentIds, ...(reference && { referenceId: reference.id }) });
      if (generation === latest.current.generation && draftValue.current === text) {
        setRemoved('');
        setMode(undefined);
        setHistoryBefore(before);
        dictations.restore(result.view.draft,result.view.dictationIds);
        draftValue.current = result.view.draft;
        setDraft(result.view.draft);
      }
    } catch (error) { if (generation === latest.current.generation) setError(displayError(error)); }
    finally { if (generation === latest.current.generation) setSending(false); }
  }

  async function openPicker(kind: CompanionWindowMode) {
    const token = ++pickerToken.current;
    setPicker({ kind, choices: [] });
    setError('');
    setPicking(kind !== 'file');
    if (kind === 'file') {
      void request({ op: 'cancelChoices' }).catch(() => {});
      return;
    }
    try {
      const result = await request({ op: 'choices', kind });
      if (token === pickerToken.current) setPicker({ kind, choices: result.choices ?? [] });
    } catch (error) { if (token === pickerToken.current) setError(displayError(error)); }
    finally { if (token === pickerToken.current) setPicking(false); }
  }

  function cancelPicker(abort = true) {
    pickerToken.current++;
    setPicker(undefined);
    setPicking(false);
    setError('');
    if (abort) void request({ op: 'cancelChoices' }).catch(() => {});
  }

  async function choose(action: Extract<Request, { op: 'pickFile' | 'choose' }>) {
    if (picking) return;
    const token = ++pickerToken.current;
    const old = latest.current.reference?.id;
    const before = latest.current.attachments?.length;
    setPicking(true);
    setError('');
    try {
      const { view } = await request(action);
      if (token === pickerToken.current && (view.reference?.id !== old || before !== view.attachments?.length)) cancelPicker(false);
    } catch (error) { if (token === pickerToken.current) setError(displayError(error)); }
    finally { if (token === pickerToken.current) setPicking(false); }
  }

  function action(op: 'close' | 'openMain' | 'remove') {
    setError('');
    const { generation, reference } = latest.current;
    const pending = op === 'openMain' && !call.current ? draftWrite.current : Promise.resolve();
    void pending.then(() => {
      if (generation !== latest.current.generation) throw Error('悬浮窗已变化。');
      return request({ op });
    }).then(() => {
      if (op === 'remove' && reference && generation === latest.current.generation && latest.current.open && !latest.current.reference) {
        setIncludeReference(false);
        setRemoved(reference.kind === 'window' ? '本次上下文已移除' : '本次引用已移除');
      }
    }).catch(error => { if (latest.current.open && latest.current.generation === generation) setError(displayError(error)); });
  }

  async function startCall() {
    const { owner, generation, reference } = latest.current;
    const ticket = observer.current;
    if (call.current || !owner || !ticket || ticket.ownerId !== owner || ticket.generation !== generation) return;
    if (!navigator.onLine) { setError('网络未连接，恢复后可开始通话。'); return; }
    const identity = call.current = { ownerId: owner, token: crypto.randomUUID(), generation, observer:ticket.token };
    const referenceId = includeReference && reference?.kind !== 'file' ? reference?.id : undefined;
    setNotice(false);
    setError('');
    setStartAt(Date.now());
    setApproval(undefined);
    setVoice({ ...identity, type: 'state', mode: 'starting', label: '正在接通' });
    try { await bridge.personalVoice({ ...identity, op: 'start', ...(referenceId && { referenceId }) }); }
    catch (error) {
      if (call.current !== identity) return;
      call.current = undefined;
      setVoice(undefined);
      setError(displayError(error));
    }
  }

  async function voiceAction(op: 'finish' | 'close' | 'mute' | 'resume' | 'interrupt' | 'manual' | 'discard') {
    const identity = call.current;
    if (!identity) return;
    if (op === 'manual' && draftValue.current.length + manual.length + voicePrefix.length + 1 > companionDraftLimit) {
      setError('草稿过长，原稿和转写均已保留。');
      return;
    }
    setError('');
    try {
      const result = await bridge.personalVoice({ ...identity, op });
      if (op === 'manual' && result.draft && call.current === identity) {
        receiveTranscript(result.draft,result.dictationId);
      }
    } catch (error) { if (call.current === identity) setError(displayError(error)); }
  }

  async function decideApproval(approvalId:string, decision:'allow'|'deny') {
    const identity = call.current;
    if (!identity || approval?.id !== approvalId || identity.generation !== latest.current.generation ||
        !document.hasFocus() || privatePause || quiet) return {approvalBusy:true as const};
    approvalError();
    try { return await bridge.personalVoice({ ...identity, op:'approval', approvalId, decision }); }
    catch (error) { if (call.current === identity) approvalError(displayError(error)); throw error; }
  }

  function receiveTranscript(text: string,dictationId?:string) {
    const body = [draftValue.current, voicePrefix + text].filter(Boolean).join('\n');
    if (body.length > companionDraftLimit) { setError('草稿过长，请先缩短已有内容。'); return; }
    if(dictationId)dictations.append(dictationId);
    saveDraft(body);
    setMode(undefined);
  }

  async function paste(files: File[]) {
    const {generation, attachments} = latest.current;
    if (files.length + (attachments?.length ?? 0) > 20) { setError('最多添加 20 份附件。'); return; }
    setPicking(true);
    setError('');
    try {
      for (const file of files) {
        if (!file.type.startsWith('image/')) throw Error('请通过添加文件选择这份资料。');
        if (file.size > 10 * 1024 * 1024) throw Error('每张图片最多 10 MiB。');
        const data = new Uint8Array(await file.arrayBuffer());
        if (!latest.current.open || generation !== latest.current.generation) return;
        await request({op:'pasteImage', data, mime:file.type});
      }
    } catch (error) { if (generation === latest.current.generation) setError(displayError(error)); }
    finally { if (generation === latest.current.generation) setPicking(false); }
  }

  async function decide(op: Decision) {
    const current = latest.current;
    const token = op === 'revokeSession' ? session?.token : operation?.token;
    if (!token || !current.open || current.generation !== view.generation ||
        token !== (op === 'revokeSession' ? current.session?.token : current.operation?.token)) return;
    setError('');
    try {
      await request({op,token});
      if (quiet && op === 'stopOperation' && latest.current.generation === view.generation) action('close');
    } catch {
      if (latest.current.generation === view.generation) setError('操作状态已变化，请在主窗口核对。');
    }
  }

  async function decideTicket(action: Request & { token: string }) {
    const current = latest.current;
    const revoke = action.op === 'revokeTicketPermission';
    if (!current.open || current.generation !== view.generation ||
        action.token !== (revoke ? current.ticketPermission?.token : current.operation?.token)) return;
    setError('');
    try { await request(action); }
    catch {
      if (latest.current.generation === view.generation) {
        setError('状态已变化，请重新核对。');
        // A failed decision may be the result of a scope change while the
        // user's click was in flight. Fetch the latest card without retrying.
        const revision = ++viewToken.current;
        void bridge.command({op:'view'}).then(({view: next}) => {
          if (revision === viewToken.current) apply(next);
        }).catch(() => {});
      }
    }
  }

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (!latest.current.open || event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      if (ticket?.stage === 'ambiguous' && operation && !picker && !compact)
        void decideTicket({op:'dismissTicket',token:operation.token});
      else if (operation?.phase === 'active' || (operation?.phase === 'confirm' && !picker && !compact)) void decide('stopOperation');
      else if (picker) cancelPicker();
      else if (mode) setMode(undefined);
      else if (notice) setNotice(false);
      else action('close');
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [picker, notice, mode, active, operation]);

  if (!view.open) return null;
  const reference = view.reference?.kind === 'file' ? undefined : view.reference;
  const files = view.attachments ?? [];
  const messages = historyBefore ? view.messages.filter(m => !historyBefore.has(m.id)) : [];
  const locked = sending || picking || dictating;
  const confirmCall = () => {
    setVoice(undefined); setMode(undefined); setError(''); setIncludeReference(false); setNotice(true);
  };
  const close = <button type="button" className="companion-overlay-close" onClick={() => action('close')}
    title={'收起悬浮窗 · ' + shortcutLabel(view.shortcut)} aria-label="收起悬浮窗"><Icon name="close" size={17}/></button>;
  const ticketGrant = ticketPermission && <TicketPermission key={'ticket-permission-' + ticketPermission.token} grant={ticketPermission}
    revoke={() => decideTicket({op:'revokeTicketPermission',token:ticketPermission.token})}/>;
  const approvalCard = active && approval && !privatePause && !quiet &&
    !['starting','offline','muted','reconnect','ending'].includes(voice.mode) ?
    <VoiceApprovalCard key={approval.id} approval={approval} decide={decideApproval}/> : undefined;
  const alert = (decisionError || error) && <p className="companion-overlay-error" role="alert">{decisionError || error}</p>;
  return <main ref={panel} className="companion-overlay" data-layout={layout} aria-label="个人助理悬浮窗">
    {layout === 'editor' && !picker && <div className="companion-overlay-grip">{alert}</div>}
    {compact ? <>
      {operating && details && <div className="companion-operation-detail">
        <bdi>{operation.title || operation.app}</bdi>
        {ticket ? <div><bdi>{ticket.label}</bdi></div> : <>
          {!operation.perceptionOnly && operation.action && <div>{operation.action}</div>}
          <DesktopScope activity={operation}/>
        </>}
        {ticketGrant}
        {active && <div className="companion-operation-actions">
          {voice.mode === 'speaking' && <button type="button" onClick={() => void voiceAction('interrupt')}>只停播</button>}
          {voice.mode === 'muted' || voice.mode === 'reconnect' ?
            <button type="button" onClick={() => void voiceAction('resume')}>恢复通话</button> :
            <button type="button" onClick={() => void voiceAction('mute')}>静音</button>}
          <button type="button" onClick={() => void voiceAction('finish')}>挂断</button>
        </div>}
      </div>}
      <div className="companion-overlay-line">
        {quiet || (privatePause && !operating) ? <>
          <FriendIcon name="shield" size={18}/><strong>{quiet ? '已暂停 · 私密场景' : '通话已暂停'}</strong>
          {!quiet && <button type="button" className="companion-overlay-primary" onClick={() => void voiceAction('resume')}>恢复通话</button>}
          <button type="button" onClick={() => quiet ? void decide('stopOperation') : void voiceAction('close')}>结束本次会话</button>
        </> : operating && <>
          <button type="button" className="companion-operation" aria-expanded={details}
            onClick={() => setDetails(!details)}><i/><strong>{operation.app} · {operation.phase === 'stopping' ? '正在停止' :
              ticket?.stage === 'opening' ? '正在打开详情' : ticket?.stage === 'reading' ? '正在核对入口' :
                operation.perceptionOnly ? '正在感知' : '正在操作'}</strong>
            <span>{details ? '⌃' : '⌄'}</span></button>
          <button type="button" disabled={operation.phase === 'stopping'} className="companion-overlay-hang" onClick={() => void decide('stopOperation')}>
            <svg width="15" height="15" aria-hidden="true"><rect x="3" y="3" width="9" height="9" fill="currentColor" rx="2"/></svg>{
              operation.perceptionOnly ? '停止感知' : '我来接手'}</button>
        </>}
      </div>
      {approvalCard}
      {alert}
    </> : picker ? <ReferencePicker picker={picker} busy={picking} error={error} selectKind={kind => void openPicker(kind)}
      select={id => setPicker(current => current && { ...current, selected: id })} choose={() => {
        if (picker.kind === 'file') void choose({ op: 'pickFile' });
        else if (picker.selected) void choose({ op: 'choose', id: picker.selected });
      }} cancel={() => cancelPicker()} /> : <div className="companion-overlay-body">
      {layout !== 'editor' && alert}
      {operation?.phase === 'confirm' && (ticket?.stage === 'review' ?
        <TicketReview key={'ticket-review-' + operation.token} operation={operation} allow={rememberTicket => decideTicket({
          op:'allowOperation',token:operation.token,...(rememberTicket && {rememberTicket}),
        })} cancel={() => decide('stopOperation')}/> :
        !ticket && <OverlayReview key={'operation-review-' + operation.token} operation={operation} decide={decide}/>)}
      {operation && ticket && ['complete','handedBack','ambiguous'].includes(ticket.stage) &&
        <TicketResult key={'ticket-result-' + operation.token} operation={operation}
        choose={choiceId => decideTicket({op:'chooseTicket',token:operation.token,choiceId})}
        dismiss={() => decideTicket({op:'dismissTicket',token:operation.token})}/>}
      {!ticket && (operation?.phase === 'stopped' || operation?.phase === 'changed') &&
        <div className="companion-operation-notice" role="status">
          <strong>{operation.phase === 'changed' ? '目标或权限已变化' : operation.perceptionOnly ? '感知已停止' : '操作已停止'}</strong>
          {(operation.reason || operation.uncertain) && <span>{operation.reason || '结果未知'}</span>}
        </div>}
      {session && !sessionExpired && <div className="companion-operation-session" role="status">
        <details key={session.token}><summary>本次授权 · <bdi>{session.app}</bdi>{deadline && <> · 至 <time>{deadline}</time></>}</summary>
          <bdi>{grantSummary(session)}</bdi></details>
        <button type="button" onClick={() => void decide('revokeSession')}>撤销授权</button>
      </div>}
      {ticketGrant}
      {active && voice ? <CallPanel state={voice} startAt={startAt} marker={meter} manual={manual} approval={approvalCard} controls={<>
          {voice.mode === 'reconnect' || voice.mode === 'muted' ? <button type="button" aria-label="恢复通话" onClick={() => void voiceAction('resume')}><Icon name="muted" />恢复</button> :
            <button type="button" aria-label="静音" disabled={voice.mode === 'starting' || voice.mode === 'offline'} onClick={() => void voiceAction('mute')}><Icon name="mic" />静音</button>}
          <button type="button" className="companion-overlay-hang" onClick={() => void voiceAction('finish')}><Icon name="end" />挂断</button>
        </>} review={<div className="companion-overlay-review">
          <button type="button" onClick={() => void voiceAction('discard')}>取消</button>
          <button type="button" onClick={() => void voiceAction('manual')}>转为文字草稿</button>
        </div>} /> : notice ? <VoicePrompt showCancelHint={false} className="companion-overlay-notice" label="开始语音通话" cancel={() => setNotice(false)} start={() => void startCall()} startLabel="开始通话">
        <strong>语音通话</strong>
        {reference && <><OverlayReference key={reference.id} reference={reference} remove={() => action('remove')} />
          <label><input type="checkbox" checked={includeReference}
            onChange={event => setIncludeReference(event.currentTarget.checked)} />附上引用</label></>}
      </VoicePrompt> : <>
        {voice?.mode === 'error' && <div className="companion-overlay-voice-error" role="status">
          <span>{voice.label}{voice.subtitle && <> · {voice.subtitle}</>}</span>
          {(voice.issue === 'permission' || voice.issue === 'assets') && <button type="button" onClick={() => action('openMain')}>打开主窗口</button>}
          <button type="button" aria-label="收起提示" onClick={() => setVoice(undefined)}><Icon name="close" /></button>
        </div>}
        {!!messages.length && <div className="companion-overlay-history" ref={history} aria-label="本次对话" role="log" onScroll={event => {
          const node = event.currentTarget;
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 20;
        }}>
          {messages.map(message => <p key={message.id} data-role={message.role}>{message.text}</p>)}
        </div>}
        {removed && !reference && <div role="status" className="companion-overlay-held-draft">{removed}
          <button type="button" aria-label="收起提示" onClick={()=>setRemoved('')}><Icon name="close"/></button></div>}
        {reference && <OverlayReference key={reference.id} reference={reference} remove={() => action('remove')} />}
        {!!files.length && <div className="companion-overlay-files">{files.map(file =>
          <button key={file.id} type="button" disabled={locked} title={'移除 ' + file.title}
            onClick={() => void request({op:'detach',id:file.id}).catch(e => setError(displayError(e)))}>
            <FriendIcon name="file" size={14}/><span>{file.title}</span><Icon name="close" size={14}/>
          </button>)}</div>}
        {mode === 'add' && <div role="group" aria-label="添加资料或选择工作方式" className="companion-overlay-options">
          <button type="button" onClick={() => {setMode(undefined); void openPicker('window');}}><FriendIcon name="workbench" />引用窗口或选区</button>
          <button type="button" onClick={() => {setMode(undefined); void choose({op:'pickFile'});}}><FriendIcon name="folder" />添加文件</button>
          <button type="button" onClick={() => setMode('dictate')}><Icon name="mic" />按住听写</button>
          <button type="button" onClick={confirmCall}><Icon name="wave" />持续通话…</button>
        </div>}
        {mode === 'dictate' && view.owner && <div className="companion-overlay-dictate">
          <DoroVoice inline ownerId={view.owner} key={view.generation} onCall={confirmCall} disabled={sending || picking}
            onText={receiveTranscript} inputRef={input} onBusyChange={setDictating}
            invoke={request => bridge.dictate({...request,generation:view.generation})}/>
          <button type="button" disabled={dictating} onClick={() => setMode(undefined)}>切换为打字</button>
        </div>}
        <div className="companion-overlay-line">
          <button type="button" className="companion-overlay-main" disabled={locked} onClick={() => action('openMain')} title="打开主窗口" aria-label="打开主窗口"><FriendMark size={25}/></button>
          <button type="button" disabled={locked} title="添加资料或选择工作方式" aria-label="添加资料或选择工作方式"
            aria-expanded={mode === 'add'} onClick={() => setMode(mode === 'add' ? undefined : 'add')}><FriendIcon name="plus" size={21}/></button>
          <textarea ref={input} value={draft} aria-label="悬浮窗草稿" placeholder={historyBefore ? '继续说…' : '交办一件事…'} rows={1} maxLength={companionDraftLimit}
            readOnly={sending} onFocus={() => { if (mode === 'add') setMode(undefined); }}
            onChange={event => saveDraft(event.currentTarget.value)}
            onPaste={event => {
              const files = Array.from(event.clipboardData.files);
              if (!files.length) return;
              event.preventDefault();
              if (!locked) void paste(files);
            }} onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                void send();
              }
            }} />
          {mode !== 'dictate' && <button type="button" aria-label="语音输入" title="语音输入" disabled={locked}
            onClick={() => setMode('dictate')}><Icon name="mic" size={19}/></button>}
          <button type="button" className="companion-overlay-send" aria-label="发给个人助理" title="发给个人助理"
            disabled={locked || (!draft.trim() && !files.length)} onClick={() => void send()}><Icon name="send" size={19} /></button>
          <i/>
          <button type="button" disabled={locked} onClick={() => action('openMain')} aria-label="在主窗口继续编辑" title="在主窗口继续编辑"><Icon name="main" size={17} /></button>
          {close}
        </div>
      </>}
    </div>}
  </main>;
}

export function mountCompanionWindow() {
  const element = document.getElementById('root');
  const bridge = (window as Window & { friendCompanionWindow?: CompanionWindowBridge }).friendCompanionWindow;
  if (!element || !bridge) return;
  document.documentElement.dataset.companionOverlay = 'true';
  createRoot(element).render(<CompanionOverlay bridge={bridge} />);
}
