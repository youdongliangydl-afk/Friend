import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import {
  companionDraftLimit, companionShortcut, companionWindowModes, type CompanionWindowBridge, type CompanionWindowChoice,
  type CompanionWindowCommand, type CompanionWindowMode, type CompanionWindowReference, type CompanionWindowView,
  type CompanionWindowVoiceCommand,
} from '../companion-window-contract';
import type { VoiceSignal } from '../personal-voice-contract';
import { Icon as FriendIcon, type IconName } from '../../renderer/Icons';
import { desktopPrefs } from '../preferences';
import { applyAppearance } from './Appearance';
import { FriendMark } from './FriendMark';
import { VoiceCaption } from './VoiceCaption';
import { VoicePrompt } from './VoicePrompt';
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
type CallIdentity = { ownerId: string; token: string; generation: number };
type Picker = { kind: CompanionWindowMode; choices: CompanionWindowChoice[]; selected?: string };
const emptyView: CompanionWindowView = { open: false, generation: -1, shortcut: companionShortcut, draft: '', messages: [] };

function ReferenceChip({ reference, remove }: { reference: CompanionWindowReference; remove: () => void }) {
  return <aside className="companion-overlay-reference" aria-label="本次引用">
    <div className="companion-overlay-reference-icon"><FriendIcon name={reference.kind === 'window' ? 'file' : choiceIcons[reference.kind]} size={18} /></div>
    <div className="companion-overlay-reference-content">
      <strong title={reference.title}>{reference.title}</strong>
      {reference.excerpt && <div className="companion-overlay-excerpt">“{reference.excerpt}”</div>}
    </div>
    <div className="companion-overlay-reference-actions">
      <span>{reference.automatic ? [reference.detail, '自动关联'].filter(Boolean).join(' · ') : '本次引用'}</span>
      <button onClick={remove} type="button" aria-label="移除本次引用"><Icon name="close" size={13} /> 移除</button>
    </div>
  </aside>;
}

function ReferencePicker({ picker, busy, selectKind, select, choose, cancel, error }: {
  picker: Picker; busy: boolean; selectKind: (kind: CompanionWindowMode) => void; select: (id: string) => void;
  choose: () => void; cancel: () => void; error: string;
}) {
  return <section className="companion-overlay-picker" aria-label="选择引用">
    <h2>选择引用</h2>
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
      {busy && !picker.choices.length ? <p className="companion-overlay-empty">正在查找可引用的{choicesLabel[picker.kind]}…</p> :
        !picker.choices.length && <p className="companion-overlay-empty">{
          picker.kind === 'file' ? '选择电脑上的文件作为本次引用。' :
            picker.kind === 'window' ? '没有可引用的窗口。可以在设置中检查应用感知权限。' : `没有可引用的${choicesLabel[picker.kind]}。`
        }</p>}
    </div>
    {error && <p className="companion-overlay-error" role="alert">{error}</p>}
    <footer className="companion-overlay-picker-footer">
      <small>{picker.kind === 'window' ? '确认后只读取所选窗口内已授权的文字' : '引用只用于本次对话'}</small>
      <button type="button" className="companion-overlay-secondary" onClick={cancel}>取消</button>
      <button type="button" className="companion-overlay-primary" onClick={choose} disabled={busy || (picker.kind !== 'file' && !picker.selected)}>
        {picker.kind === 'file' ? '选择文件' : '添加引用'}
      </button>
    </footer>
  </section>;
}

const waveHeights = [6, 9, 15, 11, 20, 25, 18, 11, 23, 30, 14, 11, 23, 26, 13, 9, 15, 5];
function CallPanel({ state, seconds, controls, marker, manual, review }: {
  state: VoiceState; seconds: number; controls: ReactNode; marker: RefObject<HTMLSpanElement | null>;
  manual: string; review: ReactNode;
}) {
  const time = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  const transcribing = state.mode === 'transcribing';
  return <section className="companion-overlay-call" aria-label="持续语音" data-mode={state.mode}>
    <div className="companion-overlay-call-controls">
      <span className="companion-overlay-meter" ref={marker} aria-hidden="true">
        {waveHeights.map((height, index) => <i key={index} style={{ height }} />)}
      </span>
      <strong>{state.mode === 'listening' ? '通话中' : state.label}</strong><time>{time}</time>
      {controls}
    </div>
    {manual ? <div className="companion-overlay-caption">
      <strong>请核对 · 尚未发送</strong><div>{manual}</div>{review}
    </div> : <div className="companion-overlay-caption">
      {transcribing && <strong>正在转写 · 尚未发送</strong>}
      <VoiceCaption text={state.subtitle || (transcribing ? '正在听写…' : state.label)} transcribing={transcribing} speaking={state.mode === 'speaking'} />
    </div>}
  </section>;
}

function CompanionOverlay({ bridge }: { bridge: CompanionWindowBridge }) {
  const [view, setView] = useState(emptyView);
  const latest = useRef(emptyView);
  const [draft, setDraft] = useState('');
  const draftValue = useRef('');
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
  const [voice, setVoice] = useState<VoiceState>();
  const [notice, setNotice] = useState(false);
  const [includeReference, setIncludeReference] = useState(false);
  const [manual, setManual] = useState('');
  const [startAt, setStartAt] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const meter = useRef<HTMLSpanElement>(null);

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
      pickerToken.current++;
      setPicker(undefined);
      setPicking(false);
      setNotice(false);
      setIncludeReference(false);
    }
    if (next.generation !== latest.current.generation || next.open !== latest.current.open) {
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
      setManual('');
      call.current = undefined;
      pickerToken.current++;
      following.current = true;
    }
    if (next.reference) setRemoved('');
    latest.current = next;
    setView(next);
  }

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      const token = ++viewToken.current;
      void bridge.command({ op: 'view' }).then(({ view }) => {
        if (mounted && token === viewToken.current) apply(view);
      }).catch(error => { if (mounted) setError(displayError(error)); });
    };
    const signal = (event: VoiceSignal) => {
      const identity = call.current;
      if (!identity || event.ownerId !== identity.ownerId || event.token !== identity.token) return;
      switch (event.type) {
        case 'state':
          setVoice(event);
          if (event.mode === 'ended' || event.mode === 'error') {
            call.current = undefined;
            setManual('');
          }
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
    refresh();
    return () => {
      mounted = false;
      removeChange();
      removeVoice();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, [bridge]);

  const active = !!voice && voice.mode !== 'ended' && voice.mode !== 'error';
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - startAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [active, startAt]);
  useLayoutEffect(() => {
    if (!view.open || active || notice || picker) return;
    input.current?.focus({ preventScroll: true });
  }, [view.open, view.generation, active, notice, !!picker]);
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
    const write = bridge.command({ op: 'draft', generation, text });
    draftWrite.current = write;
    void write.catch(error => { if (latest.current.generation === generation && latest.current.open) setError(displayError(error)); });
  }

  async function send() {
    const { generation, reference } = latest.current;
    const text = draftValue.current;
    if (sending || (!text.trim() && reference?.kind !== 'file')) return;
    setSending(true);
    setError('');
    try {
      await draftWrite.current;
      if (generation !== latest.current.generation || !latest.current.open) return;
      const result = await request({ op: 'send', text, ...(reference && { referenceId: reference.id }) });
      if (generation === latest.current.generation && draftValue.current === text) {
        setRemoved('');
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
    setPicking(true);
    setError('');
    try {
      const { view } = await request(action);
      if (token === pickerToken.current && view.reference?.id !== old) cancelPicker(false);
    } catch (error) { if (token === pickerToken.current) setError(displayError(error)); }
    finally { if (token === pickerToken.current) setPicking(false); }
  }

  function action(op: 'close' | 'openMain' | 'remove') {
    setError('');
    const { generation, reference } = latest.current;
    void request({ op }).then(() => {
      if (op === 'remove' && reference && generation === latest.current.generation && latest.current.open && !latest.current.reference) {
        setIncludeReference(false);
        setRemoved(reference.kind === 'window' ? '本次上下文已移除' : '本次引用已移除');
      }
    }).catch(error => { if (latest.current.open && latest.current.generation === generation) setError(displayError(error)); });
  }

  async function startCall() {
    const { owner, generation, reference } = latest.current;
    if (call.current || !owner) return;
    if (!navigator.onLine) { setError('网络未连接，恢复后可开始通话。'); return; }
    const identity = call.current = { ownerId: owner, token: crypto.randomUUID(), generation };
    const referenceId = includeReference && reference?.kind !== 'file' ? reference?.id : undefined;
    setNotice(false);
    setError('');
    setStartAt(Date.now());
    setSeconds(0);
    setVoice({ ...identity, type: 'state', mode: 'starting', label: '正在准备本机语音' });
    try { await bridge.personalVoice({ ...identity, op: 'start', ...(referenceId && { referenceId }) }); }
    catch (error) {
      if (call.current !== identity) return;
      call.current = undefined;
      setVoice(undefined);
      setError(displayError(error));
    }
  }

  async function voiceAction(op: 'close' | 'mute' | 'resume' | 'interrupt' | 'manual' | 'discard') {
    const identity = call.current;
    if (!identity) return;
    if (op === 'manual' && draftValue.current.trim()) {
      setError('请先处理已有草稿，再转入这句语音。');
      return;
    }
    setError('');
    try {
      const result = await bridge.personalVoice({ ...identity, op } as CompanionWindowVoiceCommand);
      if (op === 'manual' && result.draft && call.current === identity) saveDraft(result.draft);
    } catch (error) { if (call.current === identity) setError(displayError(error)); }
  }

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (!latest.current.open || event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      if (picker) cancelPicker();
      else if (notice) setNotice(false);
      else action('close');
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [picker, notice]);

  if (!view.open) return null;
  const { reference } = view;
  return <main className="companion-overlay" aria-label="个人助理悬浮窗">
    <header className="companion-overlay-header">
      <FriendMark size={21} /><h1>个人助理</h1>
      {!picker && !active && <kbd title="全局快捷键">{shortcutLabel(view.shortcut)}</kbd>}
      <button type="button" className="companion-overlay-main" onClick={() => action('openMain')}>打开主窗口 <Icon name="main" size={14} /></button>
      <button type="button" className="companion-overlay-close" onClick={() => action('close')} aria-label="关闭悬浮窗"><Icon name="close" size={16} /></button>
    </header>
    {picker ? <ReferencePicker picker={picker} busy={picking} error={error} selectKind={kind => void openPicker(kind)}
      select={id => setPicker(current => current && { ...current, selected: id })} choose={() => {
        if (picker.kind === 'file') void choose({ op: 'pickFile' });
        else if (picker.selected) void choose({ op: 'choose', id: picker.selected });
      }} cancel={() => cancelPicker()} /> : <div className="companion-overlay-body">
      <div className="companion-overlay-history" ref={history} aria-label="主对话最近消息" role="log" onScroll={event => {
        const node = event.currentTarget;
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 20;
      }}>
        {view.messages.map(message => <p key={message.id} data-role={message.role}>{message.text}</p>)}
      </div>
      {error && <p className="companion-overlay-error" role="alert">{error}</p>}
      {removed && !reference && <div role="status" className="companion-overlay-held-draft"><FriendIcon name="check" size={14} />{removed}</div>}
      {reference && reference.kind !== 'file' && (notice || (active && includeReference)) &&
        <ReferenceChip reference={reference} remove={() => action('remove')} />}
      {active && voice ? <>
        <CallPanel state={voice} seconds={seconds} marker={meter} manual={manual} controls={<>
          {voice.mode === 'speaking' && <button type="button" aria-label="只停播" onClick={() => void voiceAction('interrupt')}>只停播</button>}
          {voice.mode === 'reconnect' || voice.mode === 'muted' ? <button type="button" aria-label="恢复通话" onClick={() => void voiceAction('resume')}><Icon name="muted" /></button> :
            <button type="button" aria-label="静音" disabled={voice.mode === 'starting' || voice.mode === 'offline'} onClick={() => void voiceAction('mute')}><Icon name="mic" /></button>}
          <button type="button" className="companion-overlay-hang" onClick={() => void voiceAction('close')}><Icon name="end" /> 挂断</button>
        </>} review={<div className="companion-overlay-review">
          <button type="button" onClick={() => void voiceAction('discard')}>取消</button>
          <button type="button" onClick={() => void voiceAction('manual')}>转为文字草稿</button>
        </div>} />
        {reference && !includeReference && <div className="companion-overlay-held-draft">本次引用仅保留在文字草稿中</div>}
        {draft && <div className="companion-overlay-held-draft"><FriendIcon name="compose" /><span>{draft}</span><small>未发草稿 · 挂断后保留</small></div>}
      </> : notice ? <VoicePrompt className="companion-overlay-notice" label="开始语音通话" cancel={() => setNotice(false)} start={() => void startCall()} startLabel="开始通话">
        <strong>和个人助理通话</strong>
        <p>在本机转写。说完一句，文字会发给当前模型，回复会朗读。关闭悬浮窗会停止收音和播报。</p>
        {draft && <p>未发送的文字会留在草稿。</p>}
        {reference?.kind === 'file' && <p>附件仅保留在文字草稿中，不会随语音发送。</p>}
        {reference && reference.kind !== 'file' && <label><input type="checkbox" checked={includeReference}
          onChange={event => setIncludeReference(event.currentTarget.checked)} />随第一条语音发送本次引用</label>}
      </VoicePrompt> : <>
        {voice?.mode === 'error' && <div className="companion-overlay-voice-error" role="status">
          <span>{voice.label} · {voice.subtitle}</span>
          {(voice.issue === 'permission' || voice.issue === 'assets') && <button type="button" onClick={() => action('openMain')}>打开主窗口</button>}
          <button type="button" aria-label="收起提示" onClick={() => setVoice(undefined)}><Icon name="close" /></button>
        </div>}
        <div className="companion-overlay-composer">
          {reference && <ReferenceChip reference={reference} remove={() => action('remove')} />}
          <textarea ref={input} value={draft} aria-label="给个人助理发消息" placeholder="说说你想问什么或交办什么…" rows={2} maxLength={companionDraftLimit}
            onChange={event => saveDraft(event.currentTarget.value)} onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                void send();
              }
            }} />
          <div className="companion-overlay-composer-actions">
            <button type="button" className="companion-overlay-add" title="添加文件" aria-label="添加文件" disabled={picking}
              onClick={() => void choose({ op: 'pickFile' })}><FriendIcon name="plus" size={16} /></button>
            <button type="button" className="companion-overlay-select" onClick={() => void openPicker('window')}><FriendIcon name="workbench" />选择引用</button>
            <button type="button" className="companion-overlay-start" onClick={() => {
              setVoice(undefined); setError(''); setIncludeReference(false); setNotice(true);
            }}><Icon name="wave" />语音通话</button>
            <button type="button" className="companion-overlay-send" aria-label="发送" title="发送" disabled={sending || (!draft.trim() && reference?.kind !== 'file')}
              onClick={() => void send()}><Icon name="send" size={19} /></button>
          </div>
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
