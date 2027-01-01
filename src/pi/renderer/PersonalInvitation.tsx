import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CompanionView } from '../companion-contract';
import type { InvitationCommand, InvitationEvidence, InvitationIssue, PersonalInvitation } from '../personal-invitation-contract';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayClock = new Intl.DateTimeFormat('zh-CN', {
  month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function time(at?: number, format = clock) {
  return at !== undefined && Number.isFinite(new Date(at).getTime()) ? format.format(at) : undefined;
}

const fields = {
  date: '日期', time: '碰面时间', location: '碰面地点', recipient: '邀约对象',
} satisfies Record<NonNullable<InvitationIssue['field']>, string>;

export function PersonalInvitationChanges({ changes, unchangedLocation }: {
  changes?: PersonalInvitation['changes'];
  unchangedLocation?: string;
}) {
  if (!changes?.length) return null;
  const showLocation = unchangedLocation && changes.some(change => change.field === 'time') &&
    !changes.some(change => change.field === 'location');
  return <dl className="personal-invitation__changes" aria-label="本轮修改">
    {changes.map(change => <div key={change.field}>
      <dt>{fields[change.field]}</dt>
      <dd><del>{change.before}</del><span role="img" aria-label="改为">→</span><strong>{change.after}</strong></dd>
    </div>)}
    {showLocation && <div><dt>原地点</dt><dd>{unchangedLocation}</dd></div>}
  </dl>;
}

type InvitationResponse = Pick<CompanionView, 'invitationSource'>;
type SourcePreview = Pick<NonNullable<InvitationResponse['invitationSource']>, 'key' | 'label' | 'text'> & { expires: number };
const sourcePreviewLifetime = 5 * 60_000;

type CardProps = {
  item: PersonalInvitation;
  run: (command: InvitationCommand) => Promise<InvitationResponse>;
  outgoing?: ReactNode;
  onVoiceInput?: () => void;
  canInspectEvidence?: boolean;
};
type Action = InvitationCommand['op'];

const failures: Record<Action, string> = {
  invitationReply: '草稿未更新，请重试',
  invitationHold: '草稿未暂缓，请重试',
  invitationResume: '未能恢复草稿，请重试',
  invitationCalendar: '暂时无法核对日历',
  invitationEvidence: '暂时无法打开原文',
  invitationRestore: '未能找回原稿，请重试',
};

type SourceButtonProps = {
  label: string;
  open: (trigger: HTMLButtonElement) => void;
  disabled: boolean;
  controls: string;
  expanded: boolean;
};

function Evidence({ row, source }: { row: InvitationEvidence; source?: SourceButtonProps }) {
  const label = row.label || (row.kind === 'mail' ? '预约邮件' : '日历忙闲');
  return <div>
    <dt>{source ? <SourceButton {...source} /> : row.kind === 'calendar' ? '日历' : label}</dt>
    <dd>{row.detail}</dd>
  </div>;
}

function SourceButton({ label, open, disabled, controls, expanded }: SourceButtonProps) {
  return <button type="button" className="personal-invitation__source" onClick={event => open(event.currentTarget)}
    disabled={disabled} aria-controls={controls} aria-expanded={expanded} aria-label={`查看原文，${label}`}>
    {label}<span aria-hidden>↗</span>
  </button>;
}

export function PersonalInvitationCard(props: CardProps) {
  return <InvitationCard key={props.item.id + ':' + props.item.version} {...props} />;
}

function InvitationCard({ item, run, outgoing, onVoiceInput, canInspectEvidence }: CardProps) {
  const title = useId();
  const input = useId();
  const sourceId = useId();
  const sourceHeading = useId();
  const [editing, edit] = useState(false);
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState('');
  const [source, setSource] = useState<SourcePreview>();
  const inFlight = useRef(false);
  const sourceTrigger = useRef<HTMLButtonElement>(null);
  const sourceRegion = useRef<HTMLElement>(null);
  const location = { id: item.id, version: item.version };
  const held = item.status === 'held';
  const checking = item.status === 'needs_input';
  const ready = item.status === 'review';
  const missingCalendar = item.issues.some(issue => issue.kind === 'missing_calendar');
  const timeIssue = missingCalendar || item.issues.some(issue => issue.field === 'time');
  const locationIssue = item.issues.some(issue => issue.field === 'location');
  const meeting = time(item.meetingAt, dayClock);
  const admission = time(item.admissionAt);
  const shownLocation = locationIssue ? undefined : item.location;
  const hasDetails = meeting || admission || shownLocation;
  const optionSources = new Set(item.issues.flatMap(issue => issue.options?.map(option => option.sourceKey) ?? []));
  const evidence = item.evidence.filter(row => !optionSources.has(row.key));
  const proposed = held ? undefined : time(item.issues.find(issue => issue.field === 'time')?.proposedAt);
  const meetingDay = proposed && item.meetingAt !== undefined
    ? time(item.meetingAt, new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })) : undefined;
  const issues = item.issues.map(issue => ({
    issue,
    label: evidence.some(row => row.detail === issue.label) || issue.options?.length ? undefined : issue.label,
  })).filter(({ issue, label }) => label || issue.options?.length);
  const busy = pending !== undefined;
  const allowedSource = source && canInspectEvidence && item.evidence.some(row => row.kind === 'mail' && row.key === source.key);
  const visibleSource = source && allowedSource && Date.now() < source.expires ? source : undefined;

  useEffect(() => {
    if (!source) return;
    if (!allowedSource) { setSource(undefined); return; }
    const timer = window.setTimeout(() => {
      if (sourceRegion.current?.contains(document.activeElement)) sourceTrigger.current?.focus();
      setSource(undefined);
    }, Math.max(0, source.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [source, allowedSource]);
  useEffect(() => {
    if (visibleSource) sourceRegion.current?.focus();
  }, [visibleSource]);

  function closeSource() {
    setSource(undefined);
    sourceTrigger.current?.focus();
  }

  async function perform(command: InvitationCommand) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(command.op);
    setError('');
    setSource(undefined);
    try {
      const result = await run(command);
      if (command.op === 'invitationEvidence') {
        const opened = result.invitationSource;
        if (opened?.key !== command.key || !opened.text.trim()) throw Error(failures.invitationEvidence);
        setSource({ key: opened.key, label: opened.label, text: opened.text, expires: Date.now() + sourcePreviewLifetime });
      }
      if (command.op === 'invitationReply') { edit(false); setReply(''); }
    } catch {
      setError(failures[command.op]);
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  function sourceButton(row: InvitationEvidence): SourceButtonProps | undefined {
    if (!canInspectEvidence || row.kind !== 'mail') return undefined;
    const expanded = visibleSource?.key === row.key;
    return {
      label: row.label || '预约邮件', controls: sourceId, expanded, disabled: busy,
      open: trigger => {
        if (expanded) { closeSource(); return; }
        sourceTrigger.current = trigger;
        void perform({ op: 'invitationEvidence', ...location, key: row.key });
      },
    };
  }

  return <>
    <section className="personal-invitation" aria-labelledby={title} aria-busy={busy}>
      <header>
        <h3 id={title}>{item.title}</h3>
        {held ? <span role="status">草稿已保留</span> : meetingDay && <span>{meetingDay}</span>}
      </header>
      {hasDetails && <dl className="personal-invitation__facts">
        {meeting && <div><dt>碰面</dt><dd className="personal-invitation__when">
          {proposed ? <div className="personal-invitation__time-change">
            <del>{time(item.meetingAt)}</del><span aria-label="改为">→</span><strong>{proposed} 待确认</strong>
          </div> : meeting}
          {proposed && admission && <span className="personal-invitation__admission">{admission} 入场</span>}
        </dd></div>}
        {admission && (!proposed || !meeting) && <div><dt>入场</dt><dd>{admission}</dd></div>}
        {shownLocation && <div><dt>地点</dt><dd>{shownLocation}</dd></div>}
      </dl>}
      {!held && !hasDetails && !evidence.length && !item.issues.length && item.summary && <p>{item.summary}</p>}
      {evidence.length > 0 && <dl className="personal-invitation__evidence" aria-label="资料">
        {evidence.map(row => <Evidence key={row.key} row={row} source={sourceButton(row)} />)}
      </dl>}
      {issues.length > 0 && <ul className="personal-invitation__issues" aria-label="待补充">
        {issues.map(({ issue, label }, index) => {
          return <li key={issue.kind + ':' + index} className={issue.options?.length ? "personal-invitation__option-row" : undefined}>
            {label && <p>{label}</p>}
            {!!issue.options?.length && <><span className="personal-invitation__entry">入口</span><ul className="personal-invitation__options">
              {issue.options.map((option, index) => {
                const source = item.evidence.find(row => row.key === option.sourceKey);
                const trigger = source && sourceButton(source);
                return <li key={option.value}>
                  {index > 0 && <span>或</span>}
                  <strong>{option.label}</strong>
                  {trigger ? <SourceButton {...trigger} /> : source && <span>{source.label}</span>}
                </li>;
              })}
            </ul></>}
          </li>;
        })}
      </ul>}
      {visibleSource && <section className="personal-invitation__original" id={sourceId} aria-labelledby={sourceHeading}
        ref={sourceRegion} tabIndex={-1} onKeyDown={event => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); closeSource(); }
        }}>
        <header>
          <strong id={sourceHeading}>{visibleSource.label || '预约邮件'}</strong>
          <button type="button" className="companion-button is-plain" onClick={closeSource}>收起</button>
        </header>
        <div className="personal-invitation__original-body" role="region" aria-label="邮件正文" tabIndex={0}>
          {visibleSource.text}
        </div>
      </section>}
      {held && <div className="personal-invitation__actions">
        <button className="companion-button" type="button" disabled={busy}
          onClick={() => void perform({ op: 'invitationResume', ...location })}>{pending === 'invitationResume' ? '正在恢复…' : '继续核对'}</button>
      </div>}
      {checking && !editing && <div className="personal-invitation__actions">
        {missingCalendar && <button className="companion-button is-primary" type="button" disabled={busy}
          onClick={() => void perform({ op: 'invitationCalendar', ...location })}>{pending === 'invitationCalendar' ? '正在核对…' : '核对日历'}</button>}
        {onVoiceInput && <button className="companion-button" type="button" disabled={busy}
          onClick={onVoiceInput}>口述补充</button>}
        <button className={'companion-button' + (missingCalendar || onVoiceInput ? '' : ' is-primary')} type="button"
          disabled={busy} onClick={() => edit(true)}>{onVoiceInput ? '文字补充' : '补充'}</button>
        <button className="companion-button is-plain" type="button" disabled={busy}
          onClick={() => void perform({ op: 'invitationHold', ...location })}>{missingCalendar ? '先不查' : '保留草稿'}</button>
      </div>}
      {checking && editing && <form className="personal-invitation__answer" onSubmit={event => {
        event.preventDefault();
        if (reply.trim()) void perform({ op: 'invitationReply', ...location, text: reply.trim() });
      }}>
        <label htmlFor={input}>{timeIssue && locationIssue ? '补充时间和地点' : locationIssue ? '补充地点' : '补充邀约'}</label>
        <textarea autoFocus id={input} rows={2} maxLength={2_000} value={reply} disabled={busy}
          onChange={event => setReply(event.target.value)} />
        <div className="personal-invitation__actions">
          <button className="companion-button is-primary" type="submit" disabled={busy || !reply.trim()}>
            {pending === 'invitationReply' ? '正在更新…' : '更新草稿'}
          </button>
          <button className="companion-button is-plain" type="button" disabled={busy}
            onClick={() => { edit(false); setReply(''); setError(''); }}>取消</button>
        </div>
      </form>}
      {ready && !outgoing && item.body && <p className="personal-invitation__draft">{item.body}</p>}
      {error && <p className="personal-invitation__error" role="alert">{error}</p>}
    </section>
    {ready && outgoing}
  </>;
}
