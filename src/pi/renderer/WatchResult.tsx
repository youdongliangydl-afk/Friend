import { useRef, useState, type ComponentProps } from 'react';
import { Icon } from '../../renderer/Icons';
import type { MatterWatch, Preparation, WatchResult } from '../companion-contract';
import { goalWhen } from './goal-proposal';
import { useWatchAction, WatchAuthor, WatchProposal, WatchScope, watchUpdate, type WatchProps } from './PersonalWatch';
import { reviewableDrafts, watchDraft, type WatchCard, type WatchEdit } from './personal-watch';
import { MeetingProposal } from './MeetingProposal';
import { MeetingCard } from './MeetingCard';
import { PersonalRosterDraft } from './PersonalRosterDraft';
import type { usePreparationGallery } from './preparation-gallery';

type CardProps = WatchProps & {
  gallery: ReturnType<typeof usePreparationGallery>;
  revise: (draft: WatchEdit) => void;
  onOpen: (id: string) => void;
};

type Comparison = NonNullable<WatchResult['comparison']>;
function Diagram({ data }: { data: Comparison }) {
  const { current, limit, kind } = data;
  if (current > 48) return <span className="watch-chart" aria-hidden="true">
    <span style={{ width: (100 * limit / current) + '%' }}/></span>;
  return <div className="watch-units" aria-hidden="true">
    {Array.from({ length: current }, (_, i) => <svg key={i} width="13" height="15" viewBox="0 0 13 15"
      data-excess={i >= limit || undefined} fill="currentColor">
      {kind === 'seats' ? <>
        <rect x="1.7" y=".8" width="9.6" height="8.8" rx="2.7" opacity=".92"/>
        <path d="M1.2 8v2.2c0 .8.6 1.2 1.2 1.2h8.2c.6 0 1.2-.4 1.2-1.2V8M3 11v2.4m7-2.4v2.4"
          stroke="currentColor" fill="none" strokeWidth="1.45" strokeLinecap="round"/>
      </> : <rect x="1" y="2" width="11" height="11" rx="3"/>}
    </svg>)}
  </div>;
}

export function ChangeHeadline({ result }: { result: WatchResult }) {
  const data = result.comparison;
  if (!data || data.current <= data.limit || data.limit < 0 || !Number.isSafeInteger(data.current) ||
      !Number.isSafeInteger(data.limit)) return <header className="watch-top"><strong>{result.summary}</strong></header>;
  const seats = data.kind === 'seats';
  return <header className="watch-top">
    <div>
      <div className="watch-event"><Icon name="schedule" size={16}/>{data.label}</div>
      <h3>{seats ? '还差 ' : '超出 '}<b>{data.current - data.limit}</b> {data.unit}</h3>
      <div className="watch-count">{seats ? data.current + ' 人，原有 ' + data.limit + ' 个座位'
        : '当前 ' + data.current + '，上限 ' + data.limit}</div>
    </div>
    <Diagram data={data}/>
  </header>;
}

function Evidence({ sources, reply }: { sources: WatchResult['evidence']; reply?: boolean }) {
  return <div className="watch-foot">
    {sources.map((source, i) => reply && i === 0 ? <div key={i} className="watch-original">
      <span>{source.title} · {goalWhen(source.at)}</span>
      {source.original && <details>
        <summary>
          <span>{/(?:…|\.\.\.)$/u.test(source.original) ? '查看原文片段' : '查看原文'}</span>
          <span>收起原文</span>
        </summary>
        <blockquote>{source.original}</blockquote>
      </details>}
      <blockquote>“{source.quote}”</blockquote>
    </div> : <details key={i}>
      <summary>
        {i ? <Icon name="file" size={14}/> :
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round"><path d="M9 5h12M9 12h12M9 19h12M3 5h1m-1 7h1m-1 7h1"/></svg>}
        {source.title}
      </summary>
      <blockquote>{source.quote}</blockquote>
      <small>{goalWhen(source.at)}</small>
    </details>)}
  </div>;
}

export function ReplyDeadline({ result, now, active }: { result: WatchResult; now: number; active: boolean }) {
  const deadline = result.replyDeadline;
  if (!deadline) return null;
  if (deadline.at === undefined) return <div className="watch-reply-deadline">
    <span>「{deadline.quote}」</span><small>{deadline.uncertain === 'time' ? '时间待核对' : '日期待核对'}</small>
  </div>;
  const due = deadline.at;
  const late = now >= due;
  const reminding = active && !late && result.replyReminderAt !== undefined;
  return <div className="watch-reply-deadline" role={reminding ? 'status' : undefined}>
    <span>答复期限 <time dateTime={new Date(due).toISOString()}>{goalWhen(due)}</time></span>
    {reminding ? <small>还有 {Math.ceil((due - now) / 60_000)} 分钟</small> : late && <small>已到期</small>}
  </div>;
}

function Preview({ item, pending, adopt, ignore, back, revise, canIgnore, previous }: {
  item: Preparation; pending: boolean; canIgnore: boolean; adopt: () => void;
  ignore: () => void; back: () => void; revise: () => void; previous?: Preparation;
}) {
  const [full, expand] = useState(false);
  const shown = item.body.trim().split(/\r?\n/u).filter(Boolean).slice(0, 2).join('\n').slice(0, 160);
  const abbreviated = shown !== item.body.trim();
  const editable = item.expires > Date.now();
  return <section className="watch-panel watch-preview" aria-label="成果预览"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || pending) return;
      event.stopPropagation();
      if (full) expand(false); else back();
    }}>
    <header><strong>{item.title}</strong>
      <button type="button" className="companion-button is-link" disabled={pending}
        onClick={back}>返回原消息</button></header>
    <p className="watch-document">{full ? item.body : shown}</p>
    {abbreviated && <button type="button" aria-expanded={full} className="companion-button is-link"
      onClick={() => expand(!full)}>{full ? '收起完整预览' : '完整预览'}<Icon name="forward" size={14}/></button>}
    <small>第 {item.version} 版 · 依据 {item.source}</small>
    {previous && <details className="watch-history">
      <summary>对照第 {previous.version} 版</summary><p>{previous.body}</p>
    </details>}
    <div className="watch-actions">
      {item.state === 'adopted' ? <strong role="status">已采用</strong> :
        <button type="button" className="companion-button is-primary" disabled={pending || !editable}
          onClick={adopt}>采用这份</button>}
      {editable && <button type="button" className="companion-button" disabled={pending} onClick={revise}>改一下</button>}
      {item.state === 'ready' && <button type="button" className="companion-button is-plain"
        disabled={pending || !canIgnore || !editable} onClick={ignore}>忽略</button>}
    </div>
  </section>;
}

function ResultCard({ watch, view, run, gallery, revise, onOpen }: CardProps & { watch: MatterWatch }) {
  const [selection, select] = useState<{ id: string; version: number }>();
  const { act, pending, error } = useWatchAction({ view, run });
  const origin = useRef<HTMLButtonElement>(null);
  const result = watch.result;
  const roster = watch.roster && <PersonalRosterDraft key={watch.roster.fingerprint}
    view={view} run={run} watch={watch} roster={watch.roster}/>;
  if (!result || result.dismissed) return roster;
  const reply = result.kind === 'reply';
  const visible = reviewableDrafts(watch, gallery.now).filter(d => d !== gallery.hidden);
  const selected = visible.find(item => item.id === selection?.id && item.version === selection.version);
  const hidden = gallery.hidden?.watchId === watch.id ? gallery.hidden : undefined;
  const editable = watch.deadline > gallery.now && (watch.state === 'active' || watch.state === 'paused');
  const reminding = watch.state === 'active' && result.replyReminderAt !== undefined &&
    result.replyDeadline?.at !== undefined && result.replyDeadline.at > gallery.now;
  const latest = selection && visible.find(item => item.id === selection.id);
  function choose(item: Preparation) {
    if (item.state === 'ready' && item.expires <= Date.now()) return;
    gallery.markRead(item);
    select({ id: item.id, version: item.version });
  }
  function back() {
    select(undefined);
    requestAnimationFrame(() => origin.current?.focus({ preventScroll: true }));
  }
  return <>
    {roster}
    <div className="watch-event-card" aria-busy={pending}>
      {reply && <header className="watch-reply-head">
        <ReplyDeadline result={result} now={gallery.now} active={watch.state === 'active'}/>
        <strong>{result.summary}</strong>
      </header>}
      {!reply && (watch.condition
        ? <header className="watch-reply-head"><strong>{result.summary}</strong></header>
        : <ChangeHeadline result={result}/>)}
      <div className="watch-bottom">
        {reply ? <Evidence sources={result.evidence} reply/> : result.comparison?.details}
        <div className="watch-actions">
          {visible.map((item, index) => <button key={item.id} type="button"
            className={'companion-button' + (!index ? ' is-primary' : '')} disabled={pending}
            aria-expanded={selected === item}
            onClick={event => { origin.current = event.currentTarget; choose(item); }}>
            看{item.title}
          </button>)}
          {!visible.length && !hidden && !watch.condition && <span role="status">成果已到期</span>}
          {editable && (reply ? <>
            {reminding && <button type="button" className="companion-button" disabled={pending}
              onClick={() => void act(watchUpdate(watch, 'snoozeReply'))}>暂时不用</button>}
            <button type="button" className="companion-button" disabled={pending}
              onClick={() => void act(watchUpdate(watch, 'handled'))}>我已处理</button>
            {!reminding && <button type="button" className="companion-button is-plain" disabled={pending}
              onClick={() => void act(watchUpdate(watch, 'stop'))}>停止跟进</button>}
          </> : <button type="button" className="companion-button is-plain" disabled={pending || !!hidden}
            onClick={() => void act(watchUpdate(watch, 'dismiss'))}>暂时不用</button>)}
        </div>
      </div>
    </div>
    {!reply && <Evidence sources={result.evidence}/>}
    {selected && <Preview key={JSON.stringify(selection)} item={selected} pending={pending}
      previous={watch.archived?.find(item => item.id === selected.id && item.version < selected.version)}
      back={back} canIgnore={!gallery.hidden}
      adopt={() => void act({ op: 'adopt', id: selected.id, version: selected.version }, next => {
        const saved = next.watches?.find(w => w.id === watch.id)?.result?.drafts.find(d => d.id === selected.id);
        if (!saved || saved.state !== 'adopted' || saved.sessionId !== selected.sessionId ||
          saved.version <= selected.version || saved.body !== selected.body) throw Error('成果已更新，请重新核对。');
        select({ id: saved.id, version: saved.version });
      })}
      revise={() => revise({ owner: view.owner, id: selected.id, version: selected.version, watchId: watch.id, title: selected.title })}
      ignore={() => { gallery.ignore(selected); back(); }}/>}
    {selection && !selected && !pending && <div role="status" className="watch-actions">
      <span>这版成果已更新或到期。</span>
      {latest && <button type="button" className="companion-button" onClick={() => choose(latest)}>核对新版</button>}
      <button type="button" className="companion-button is-link" onClick={back}>返回原消息</button>
    </div>}
    {hidden && <div role="status" className="watch-actions">
      <span>已忽略「{hidden.title}」</span>{gallery.undo && <button type="button" className="companion-button is-link"
        onClick={gallery.undo}>撤回</button>}
    </div>}
    {selected?.state === 'adopted' && <button type="button" className="companion-button is-link"
      onClick={() => onOpen(watch.id)}>查看原事项<Icon name="forward" size={13}/></button>}
    {(error || gallery.watchIssue?.id === watch.id) &&
      <p role="alert" className="companion-error">{error || gallery.watchIssue?.text}</p>}
  </>;
}

export function WatchConversation(props: CardProps & {
  card: Exclude<WatchCard, { type: 'once' }>;
  settings: ComponentProps<typeof WatchProposal>['settings'];
  close: () => void; once: ComponentProps<typeof WatchProposal>['once'];
}) {
  const { card, view, run, close, settings, once, onOpen } = props;
  return <article className="watch-message" data-message-id={card.id} id={'msg-' + card.id}>
    {card.type !== 'result' && <p className="watch-question">{card.title}</p>}
    <WatchAuthor at={card.at}/>
    <div className="watch-content">
      {card.type === 'ask' && card.request.meeting ?
        <MeetingProposal key={card.id} view={view} run={run} request={card.request} settings={settings} close={close}/> :
      card.type === 'ask' ? <WatchProposal view={view} run={run} request={card.request}
        settings={settings} close={close} once={once}/> :
      card.type === 'scope' && card.watch.meeting ?
        <MeetingCard key={card.watch.id} view={view} run={run} watch={card.watch} meeting={card.watch.meeting}
          onOpen={() => onOpen(card.watch.id)}/> :
      card.type === 'scope' ? <WatchScope watch={card.watch} onOpen={() => onOpen(card.watch.id)}/> :
        <ResultCard {...props} watch={card.watch}/>}
    </div>
  </article>;
}

export function WatchRevision({ view, run, edit, text, close, back }: WatchProps & {
  edit: WatchEdit; text: string; close: (saved?: boolean) => void; back: () => void;
}) {
  const { act, pending, error } = useWatchAction({ view, run });
  const item = watchDraft(view, edit);
  const reviewed = edit.text && edit.text === text.trim() ? edit.text : undefined;
  return <section className="watch-panel watch-revision" aria-label="修改成果" aria-busy={pending}>
    <header><strong>{edit.title} · 第 {edit.version} 版</strong>
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={() => close()}>移除引用</button></header>
    {!item ? <p role="status">成果已更新或到期，请重新预览。</p> : reviewed && <>
      <p>{reviewed}</p>
      <div className="watch-actions">
        <button type="button" className="companion-button is-primary" disabled={pending}
          onClick={() => void act({ op: 'revise', id: item.id, version: item.version, text: reviewed }, next => {
            const saved = next.watches?.find(w => w.id === edit.watchId)?.result?.drafts.find(d => d.id === item.id);
            if (!saved || saved.version <= item.version || saved.sessionId !== item.sessionId)
              throw Error('未能核对修改结果，请查看原事项。');
            close(true);
          })}>确认修改</button>
        <button type="button" className="companion-button" disabled={pending} onClick={back}>返回编辑</button>
      </div>
    </>}
    {error && <p role="alert" className="companion-error">{error}</p>}
  </section>;
}
