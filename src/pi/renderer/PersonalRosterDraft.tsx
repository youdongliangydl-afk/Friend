import { useLayoutEffect, useRef, useState } from 'react';
import type { RosterDecision, RosterDraft } from '../companion-roster-draft';
import type { CompanionCommand, CompanionView, MatterWatch } from '../companion-contract';
import { useWatchAction, type WatchProps } from './PersonalWatch';

export function PersonalRosterDraft({ view, run, watch, roster }: WatchProps & {
  watch: MatterWatch;
  roster: RosterDraft;
}) {
  return <RosterDraftCard view={view} run={run} roster={roster}
    editable={watch.state === 'active' && watch.deadline > Date.now()}
    command={decision => ({ op: 'watchUpdate', action: 'roster', id: watch.id, version: watch.version, decision })}
    saved={view => view.watches?.find(item => item.id === watch.id)?.roster}/>;
}

export function RosterDraftCard({ view, run, roster, editable, command, saved }: WatchProps & {
  roster: RosterDraft;
  editable: boolean;
  command: (decision: RosterDecision) => CompanionCommand;
  saved: (view: CompanionView) => RosterDraft | undefined;
}) {
  const [preview, setPreview] = useState(false);
  const { act, pending, error } = useWatchAction({ view, run });
  const heading = useRef<HTMLElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const withdrawn = new Set(roster.withdrawals.map(person => person.name));
  const attending = roster.original.filter(person => !withdrawn.has(person));
  const isTentative = preview || roster.decision === 'tentative';
  useLayoutEffect(() => {
    if (preview || roster.decision) heading.current?.focus({ preventScroll: true });
  }, [preview, roster.decision]);

  function back() {
    setPreview(false);
    requestAnimationFrame(() => origin.current?.focus({ preventScroll: true }));
  }

  function choose(decision: RosterDecision) {
    void act(command(decision), next => {
      const current = saved(next);
      if (current?.fingerprint !== roster.fingerprint || current.decision !== (decision === 'undo' ? undefined : decision))
        throw Error('资料已更新，请重新核对名单。');
      if (decision === 'undo') back();
      else setPreview(false);
    });
  }

  return <section className="watch-panel personal-roster-draft" aria-label="名单草稿" aria-busy={pending}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || !preview || pending) return;
      event.stopPropagation();
      back();
    }}>
    <header><strong ref={heading} tabIndex={-1}>{roster.decision === 'tentative' ? `已整理 ${attending.length} 人版` :
      roster.decision === 'original' ? `沿用 ${roster.original.length} 人版` : preview ?
        `预览 ${attending.length} 人版` : '名单草稿 · 人数未定'}</strong></header>
    <div className="personal-roster-draft__source">{roster.source} · {roster.original.length} 人 · 场地 {roster.capacity} 座</div>
    {isTentative && <div className="personal-roster-draft__count">
      <b>{attending.length}</b> 人暂列出席 <span>· {withdrawn.size} 人待核</span>
    </div>}
    {isTentative && <details className="personal-roster-draft__people">
      <summary>查看出席名单</summary>
      <ul>{attending.map(person => <li key={person}>{person}</li>)}</ul>
    </details>}
    {roster.decision !== 'tentative' && !preview && <details className="personal-roster-draft__people">
      <summary>查看原名单</summary>
      <ul>{roster.original.map(person => <li key={person}>{person}</li>)}</ul>
    </details>}
    <details className="personal-roster-draft__people">
      <summary>{withdrawn.size} 人说要退出{isTentative ? ' · 待核' : ''}</summary>
      <ul>{roster.withdrawals.map(person => <li key={person.name}>
        <b>{person.name}</b><span>{person.source} · {person.quote}</span>
      </li>)}</ul>
    </details>
    {editable && <div className="watch-actions">
      {roster.decision ? <button type="button" className="companion-button is-link" disabled={pending}
        onClick={() => choose('undo')}>撤回选择</button> : preview ? <>
        <button type="button" className="companion-button is-primary" disabled={pending}
          onClick={() => choose('tentative')}>确认按 {attending.length} 人整理</button>
        <button type="button" className="companion-button" disabled={pending} onClick={back}>回到两版</button>
      </> : <>
        <button ref={origin} type="button" className="companion-button is-primary" disabled={pending}
          onClick={() => setPreview(true)}>预览 {attending.length} 人版</button>
        <button type="button" className="companion-button" disabled={pending}
          onClick={() => choose('original')}>沿用 {roster.original.length} 人版</button>
      </>}
    </div>}
    {error && <p className="companion-error" role="alert">{error}</p>}
  </section>;
}
