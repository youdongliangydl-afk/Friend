import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  isVisualReference, visualSceneFrames,
  type AnswerVisual, type AnswerVisualConversation, type AnswerVisualKind,
  type ResolvedVisualReference, type VisualAnchor, type VisualReference,
} from '../answer-visual-contract';
import { chooseAnswerVisuals } from '../answer-visual-policy';
import type { Message } from '../shared';
import { AnswerVisualMedia } from './AnswerVisualMedia';
import './answer-visual-reply.css';

export const answerVisualLocateEvent = 'pi-answer-visual-locate';

const kinds = ['diagram', 'video'] as const;
const labels = { diagram: '图稿', video: '视频' };

type Variant = { visual?: AnswerVisual; status?: 'generating' | 'cancelling' | 'failed' };
type View = 'original' | AnswerVisualKind;
type Located = { reference: VisualReference; visual?: AnswerVisual; status: 'loading' | 'ready' | 'missing' };

interface ReplyState {
  view: View;
  variants: Partial<Record<AnswerVisualKind, Variant>>;
  located?: Located;
  quoteError?: string;
}

const initial: ReplyState = { view: 'original', variants: {} };

function resolvedReference(messageId: string, visual: AnswerVisual, anchor: VisualAnchor): ResolvedVisualReference {
  let remaining = anchor.frame;
  const scene = visual.kind === 'video' ? visual.scenes.find(candidate => {
    const frames = visualSceneFrames(candidate.seconds);
    if (remaining < frames) return true;
    remaining -= frames;
    return false;
  }) : undefined;
  const ids = anchor.nodeIds?.length ? anchor.nodeIds : scene?.focus ?? visual.nodes.map(node => node.id);
  const excerpts = visual.nodes.filter(node => ids.includes(node.id)).map(node => node.source);
  return {
    messageId,
    kind: visual.kind,
    version: visual.version,
    anchor,
    title: visual.title,
    excerpts: [...new Set(excerpts)],
    caption: scene?.caption,
  };
}

export function useAnswerVisualReply({
  scope, message, completed, onQuote, articleRef,
}: {
  scope?: AnswerVisualConversation | null;
  articleRef: RefObject<HTMLElement | null>;
  message: Message;
  completed: boolean;
  onQuote?: (reference: ResolvedVisualReference) => void | Promise<void>;
}): { body: ReactNode | null; menu: ReactNode | null; showOriginal: boolean } {
  const eligible = !!scope && completed && message.role === 'assistant' && !message.error &&
    !message.running && !message.truncated && !message.lengthTruncated;
  const surface = scope?.surface;
  const conversationId = scope?.conversationId;
  const policy = useMemo(() => eligible && surface ? chooseAnswerVisuals(message.text, surface) : undefined,
    [eligible, surface, message.text]);
  const identity = useMemo(() => ({}), [conversationId, surface, message.id, message.text, eligible]);
  const [slot, setSlot] = useState<{ identity: object; state: ReplyState }>();
  const displayed = slot?.identity === identity ? slot.state : initial;
  const active = useRef<object | null>(null);
  const jobs = useRef(new Map<AnswerVisualKind, { token: object; cancelling: boolean }>());
  const jump = useRef<object | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const menuId = useId();

  function update(change: (state: ReplyState) => ReplyState) {
    if (active.current !== identity) return;
    setSlot(current => ({ identity, state: change(current?.identity === identity ? current.state : initial) }));
  }

  function request(op: 'read' | 'generate' | 'cancel', kind: AnswerVisualKind, version?: string) {
    if (!surface || !conversationId || !window.friendPi.answerVisual) return Promise.resolve(undefined);
    return window.friendPi.answerVisual({
      op, scope: { surface, conversationId }, messageId: message.id, kind, version,
    });
  }

  const readCached = useEffectEvent(async (kind: AnswerVisualKind) => {
    try {
      const visual = await request('read', kind);
      if (visual) update(state => state.variants[kind] ? state : {
        ...state, variants: { ...state.variants, [kind]: { visual } },
      });
    } catch {
      // A cache read can fail independently from an explicit generation request.
    }
  });

  const locate = useEffectEvent(async (event: Event) => {
    const reference = (event as CustomEvent<VisualReference>).detail;
    if (!isVisualReference(reference) || reference.messageId !== message.id) return;
    const token = {};
    jump.current = token;
    update(state => ({ ...state, view: reference.kind, located: { reference, status: 'loading' } }));
    try {
      const visual = await request('read', reference.kind, reference.version);
      if (jump.current !== token) return;
      update(state => ({
        ...state,
        located: visual?.version === reference.version
          ? { reference, visual, status: 'ready' }
          : { reference, status: 'missing' },
      }));
    } catch {
      if (jump.current === token) update(state => ({ ...state, located: { reference, status: 'missing' } }));
    }
  });

  useEffect(() => {
    if (!eligible) return;
    active.current = identity;
    const article = articleRef.current;
    function onLocate(event: Event) {
      void locate(event);
    }
    article?.addEventListener(answerVisualLocateEvent, onLocate);
    if (policy?.manual) for (const kind of kinds) void readCached(kind);
    return () => {
      article?.removeEventListener(answerVisualLocateEvent, onLocate);
      active.current = null;
      jobs.current.clear();
      jump.current = null;
    };
  }, [articleRef, eligible, identity, policy?.manual]);

  function switchTo(view: View) {
    jump.current = null;
    update(state => ({ ...state, view, located: undefined, quoteError: undefined }));
  }

  async function generate(kind: AnswerVisualKind) {
    switchTo(kind);
    if (displayed.variants[kind]?.visual || jobs.current.has(kind)) return;
    const token = {};
    jobs.current.set(kind, { token, cancelling: false });
    update(state => ({ ...state, variants: { ...state.variants, [kind]: { status: 'generating' } } }));
    let visual: AnswerVisual | null | void;
    try {
      visual = await request('generate', kind);
    } catch {
      visual = undefined;
    }
    const job = jobs.current.get(kind);
    if (job?.token !== token || job.cancelling) return;
    jobs.current.delete(kind);
    update(state => ({
      ...state,
      variants: { ...state.variants, [kind]: visual ? { visual } : { status: 'failed' } },
    }));
  }

  async function cancel(kind: AnswerVisualKind) {
    const job = jobs.current.get(kind);
    if (!job || job.cancelling) return;
    job.cancelling = true;
    update(state => ({ ...state, variants: { ...state.variants, [kind]: { status: 'cancelling' } } }));
    let next: Variant = {};
    try {
      await request('cancel', kind);
      const completedVisual = await request('read', kind);
      if (completedVisual) next = { visual: completedVisual };
    } catch {
      next = { status: 'failed' };
    }
    if (jobs.current.get(kind) !== job) return;
    jobs.current.delete(kind);
    update(state => ({ ...state, variants: { ...state.variants, [kind]: next } }));
  }

  async function mark(visual: AnswerVisual, anchor: VisualAnchor) {
    update(state => ({ ...state, quoteError: undefined }));
    try {
      await onQuote?.(resolvedReference(message.id, visual, anchor));
    } catch {
      update(state => ({ ...state, quoteError: '引用失败，可重新圈选' }));
    }
  }

  function openMenu() {
    const menu = popover.current;
    const trigger = more.current;
    if (!menu || !trigger) return;
    if (menu.matches(':popover-open')) {
      menu.hidePopover();
      return;
    }
    const rect = trigger.getBoundingClientRect();
    menu.showPopover();
    const box = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(rect.right - box.width, innerWidth - box.width - 8)) + 'px';
    menu.style.top = Math.max(8, rect.bottom + box.height + 12 > innerHeight
      ? rect.top - box.height - 5 : rect.bottom + 5) + 'px';
    menu.querySelector('button')?.focus({ preventScroll: true });
  }

  if (!policy?.manual && !displayed.located) return { body: null, menu: null, showOriginal: true };

  const { view, variants, located, quoteError } = displayed;
  const available = kinds.filter(kind => policy?.[kind] || variants[kind]?.visual || view === kind);
  const selected = view === 'original' ? undefined : variants[view];
  const visual = located ? located.visual : selected?.visual;
  const busy = selected?.status === 'generating' || selected?.status === 'cancelling';
  const body = available.length ? (
    <>
      <div className="pi-answer-visual-tabs" role="group" aria-label="回复形式">
        <button type="button" aria-pressed={view === 'original'} onClick={() => switchTo('original')}>原文</button>
        {available.map(kind => (
          <button key={kind} type="button" aria-pressed={view === kind}
            aria-controls={view === kind ? panelId : undefined}
            onClick={() => view === kind && (located || selected?.visual || busy) ? undefined : void generate(kind)}>
            {labels[kind]}
          </button>
        ))}
      </div>
      {view !== 'original' && (
        <div id={panelId} className="pi-answer-visual-panel" aria-busy={busy || located?.status === 'loading'}>
          {visual ? (
            <>
              <AnswerVisualMedia visual={visual} anchor={located?.reference.anchor}
                onMark={anchor => void mark(visual, anchor)} />
              {quoteError && <span role="status">{quoteError}</span>}
            </>
          ) : located ? (
            <span role="status">{located.status === 'missing' ? '引用版本不可用' : '正在定位引用…'}</span>
          ) : busy ? (
            <div className="pi-answer-visual-status">
              <span role="status">{selected?.status === 'cancelling' ? '正在取消…' : '正在生成…'}</span>
              <button type="button" onClick={() => void cancel(view)} disabled={selected?.status === 'cancelling'}>取消</button>
            </div>
          ) : (
            <div className="pi-answer-visual-status">
              {selected?.status === 'failed' && <span role="status">{labels[view]}生成失败</span>}
              <button type="button" onClick={() => void generate(view)}>
                {selected?.status === 'failed' ? '重试' : '生成' + labels[view]}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  ) : null;
  const menu = policy?.manual ? (
    <>
      <button ref={more} type="button" className="pi-message-icon-button" aria-label="更多回复操作"
        title="更多回复操作" aria-controls={menuId} onClick={openMenu}>⋯</button>
      <div ref={popover} id={menuId} className="pi-answer-visual-menu" popover="auto"
        role="group" aria-label="更多回复操作">
        {kinds.map(kind => (
          <button type="button" key={kind} onClick={() => {
            popover.current?.hidePopover();
            more.current?.focus({ preventScroll: true });
            void generate(kind);
          }}>
            {variants[kind]?.visual || variants[kind]?.status === 'generating' ||
              variants[kind]?.status === 'cancelling' ? '查看' + labels[kind] : '生成' + labels[kind]}
          </button>
        ))}
      </div>
    </>
  ) : null;
  return { body, menu, showOriginal: view === 'original' };
}
