import { useLayoutEffect, useRef, useState } from 'react';
import type { Pending, View } from '../shared';
import type { Act } from './Conversation';
import { QuestionCountdown } from './QuestionCountdown';
import { confirmChoice, questionMemory, reselectAnswer, timeChoice, type Choice } from './card-question';
import './work-question.css';

export function useWorkQuestions(view: View, managed: boolean) {
  const questions = managed ? [] : view.pending.filter(p => p.kind === 'question' && p.tool === 'ask_user');
  const [selected, select] = useState<string>();
  const [later, switchTo] = useState<string>();
  const current = questions.find(request => request.id === selected) ?? questions[0];
  const following = !!current && later === current.id;
  return {
    current, questions, select, following,
    answering: !!current && !following,
    switchTo: (next: boolean) => switchTo(next ? current?.id : undefined),
    remaining: current ? { ...view, pending: view.pending.filter(p => !questions.includes(p)) } : view,
  };
}

type KeyAction = (event: KeyboardEvent) => 'send' | 'alternate' | 'newline' | undefined;
export function WorkQuestion({ view, state, act, focus, focusNext, stop, actionForKey, onQuestionSettings }: {
  actionForKey?: KeyAction;
  onQuestionSettings?: () => void;
  view: View;
  state: ReturnType<typeof useWorkQuestions>;
  act: Act;
  focus: boolean;
  focusNext: () => void;
  stop: () => void;
}) {
  const current = state.current;
  const sessionId = view.session.id;
  const turn = JSON.stringify([view.session.workspace, view.messages.findLast(m => m.role === 'user')?.id]);
  const memory = questionMemory(sessionId, turn);
  if (!current) return null;
  return (
    <section aria-label="回答当前问题" className="pi-pending-card pi-work-question" data-request-id={current.id}>
      {state.questions.length > 1 && (
        <nav aria-label="待回答的问题">
          {state.questions.map((question, i) => (
            <button type="button" key={question.id} aria-pressed={current === question} onClick={() => {
              state.switchTo(false);
              state.select(question.id);
            }}>问题 {i + 1}</button>
          ))}
        </nav>
      )}
      <Answer key={JSON.stringify([sessionId, current.id, current.revision])} pending={current}
        onQuestionSettings={onQuestionSettings}
        sessionId={sessionId} actionForKey={actionForKey} memory={memory} act={act} focus={focus} following={state.following}
        switchInput={() => {
          state.switchTo(!state.following);
          if (!state.following) requestAnimationFrame(focusNext);
        }} stop={stop} />
    </section>
  );
}

function Answer({ pending, sessionId, memory, act, focus, following, switchInput, stop, actionForKey, onQuestionSettings }: {
  actionForKey?: KeyAction;
  onQuestionSettings?: () => void;
  pending: Pending;
  sessionId: string;
  memory: ReturnType<typeof questionMemory>;
  act: Act;
  focus: boolean;
  following: boolean;
  switchInput: () => void;
  stop: () => void;
}) {
  const [choice] = useState(memory.choice);
  const confirm = confirmChoice(pending, choice);
  const [changing, setChanging] = useState(false);
  const [reply, setReply] = useState(() => memory.replies.get(pending.id) ?? '');
  const [submitting, submit] = useState(false);
  const [error, setError] = useState('');
  const guard = useRef(false);
  const composing = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const showText = !following && (!confirm || changing);
  useLayoutEffect(() => {
    if (!following && focus) (field.current ?? heading.current)?.focus({ preventScroll: true });
  }, [focus, following, showText]);
  async function answer(value: string, choice?: Choice) {
    if (!value.trim() || following || guard.current) return;
    guard.current = true;
    submit(true);
    setError('');
    // The next ask_user may be rendered before the host action promise resolves.
    const previous = memory.choice;
    memory.choice = choice;
    try {
      await act({ type: 'answer', id: sessionId, requestId: pending.id, value });
      memory.replies.delete(pending.id);
    } catch (reason) {
      if (memory.choice === choice) memory.choice = previous;
      guard.current = false;
      submit(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }
  return (
    <>
      <h3 ref={heading} tabIndex={-1}>{pending.title}</h3>
      {pending.detail && pending.detail !== pending.title && <p>{pending.detail}</p>}
      {!following && (
        <div className="pi-question-options">
          {confirm && !changing ? (
            <>
              <button type="button" className="pi-work-question-link" disabled={submitting}
                onClick={() => setChanging(true)}>{confirm.change}</button>
              <button type="button" className="pi-button" disabled={submitting}
                onClick={() => void answer(confirm.cancel)}>{confirm.cancel}</button>
              <button type="button" className="pi-button pi-primary" disabled={submitting}
                onClick={() => void answer(confirm.confirm)}>{confirm.label}</button>
            </>
          ) : confirm && changing ? (
            <>
              {confirm.alternatives.map(option => (
                <button type="button" key={option} className="pi-button" disabled={submitting}
                  onClick={() => void answer(reselectAnswer(option), { options: choice!.options, value: option })}>
                  {option}
                </button>
              ))}
              <button type="button" disabled={submitting} onClick={() => setChanging(false)}>返回确认</button>
            </>
          ) : (
            pending.options?.map((option, index) => (
              <button type="button" key={option} className="pi-button" disabled={submitting} aria-label={option}
                onClick={() => void answer(option, { options: pending.options!, value: option })}>
                {pending.questionDeadline && <b>{String.fromCharCode(65 + index)}　</b>}
                {option}
                {pending.questionDeadline && index === 0 && <small>　推荐</small>}
              </button>
            ))
          )}
          {!confirm && !!pending.options?.length && pending.options.every(timeChoice) && (
            <button type="button" disabled={submitting} className="pi-work-other-time"
              onClick={() => field.current?.focus()}>其他时间</button>
          )}
        </div>
      )}
      <QuestionCountdown pending={pending} sessionId={sessionId} act={act} onSettings={onQuestionSettings} />
      {showText && (
        <div className="pi-work-answer">
          <textarea ref={field} maxLength={4000} rows={1} aria-label="直接回复这个问题"
            placeholder={changing ? '输入新的选择…' : '直接回复这个问题…'}
            value={reply} disabled={submitting}
            onChange={e => {
              if (pending.questionDeadline && !reply && e.currentTarget.value)
                void act({ type: 'waitQuestion', id: sessionId, requestId: pending.id })
                  .catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
              setReply(e.currentTarget.value);
              memory.replies.set(pending.id, e.currentTarget.value);
            }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={e => {
              if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              const action = actionForKey ? actionForKey(e.nativeEvent)
                : e.key !== 'Enter' || e.metaKey || e.ctrlKey || e.altKey ? undefined : e.shiftKey ? 'newline' : 'send';
              if (!action && e.key !== 'Enter') return;
              e.stopPropagation();
              e.preventDefault();
              if (!action) return;
              if (e.repeat) return;
              if (action === 'send') void answer(reply.trim());
              if (action === 'newline') {
                const input = e.currentTarget;
                if (input.value.length >= 4000 && input.selectionStart === input.selectionEnd) return;
                input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
                memory.replies.set(pending.id, input.value);
                setReply(input.value);
              }
            }} />
          <button type="button" aria-label="回复当前问题" className="pi-work-answer-send"
            disabled={submitting || !reply.trim()} onClick={() => void answer(reply.trim())}>↑</button>
        </div>
      )}
      {error && <p role="alert" className="pi-danger">{error}</p>}
      <footer>
        <button type="button" className="pi-work-question-link" disabled={submitting} onClick={switchInput}>
          {following ? '返回回答当前问题' : '改为补充下一轮要求'}　›
        </button>
        {!following && <button type="button" onClick={stop} disabled={submitting}>终止当前执行</button>}
      </footer>
    </>
  );
}
