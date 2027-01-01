import { useRef, useState } from 'react';
import type { CompanionRun, CompanionView } from '../companion-contract';
import { samePersonalMatterTarget, type PersonalMatterPauseCommand, type PersonalMatterPauseTarget,
  type PersonalMatterPauseView, type PersonalMatterStepState } from '../personal-matter-pause-contract';
import { errorText } from './personal-bridge';

type Props = { view: CompanionView; run: CompanionRun; settings?: () => void };

const labels: Record<PersonalMatterStepState, string> = {
  running: '进行中', stopping: '正在停止', paused: '已暂停', ready: '可继续',
  continued: '已继续', completed: '已完成', released: '已停止', cancelled: '已取消',
  authorization: '授权已变化', expired: '已到期', offline: '离线', blocked: '待核对',
  unknown: '结果待核实', submitted: '已提交',
};

const phases: Record<PersonalMatterPauseView['phase'], string> = {
  pausing: '正在暂停', paused: '已暂停', partial: '部分步骤待核对', resumed: '已继续', closed: '已结束',
};

function targetView(view: CompanionView, target?: PersonalMatterPauseTarget) {
  return view.matterPauses?.find(item => !target || [item.target, ...item.related].some(ref =>
    samePersonalMatterTarget(ref, target)));
}

function usePauseAction(run: CompanionRun) {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function act(command: PersonalMatterPauseCommand) {
    if (lock.current) return;
    lock.current = true;
    setError('');
    setPending(true);
    try {
      await run(command);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  return { act, pending, error };
}

function PauseCard({ item, run, settings }: Omit<Props, 'view'> & { item: PersonalMatterPauseView }) {
  const { act, pending, error } = usePauseAction(run);
  const base = { op: 'matterPause' as const, target: item.target };
  const ready = item.steps.filter(step => step.state === 'ready');
  const retryPause = item.phase === 'partial' && item.steps.some(step => step.state === 'running');
  const mayReview = item.phase === 'paused' || item.phase === 'partial' &&
    item.steps.some(step => ['paused', 'authorization', 'offline', 'unknown', 'blocked'].includes(step.state));
  return <section className="pi-matter-pause" aria-label={item.title + '的暂停状态'} aria-busy={pending}>
    <header>
      <strong>{item.review ? '继续「' + item.title + '」前' : item.title}</strong>
      {!item.review && <span role="status">{phases[item.phase]}</span>}
    </header>
    {!!item.steps.length && <dl>
      {item.steps.map(step => <div key={step.id}>
        <dt>{step.label}</dt><dd>{labels[step.state]}</dd>
      </div>)}
    </dl>}
    {item.review ? <div className="pi-matter-pause__actions">
      {ready.length > 0 && <button type="button" className="companion-button is-primary" disabled={pending}
        onClick={() => void act({ ...base, action: 'resume', ticket: item.review!.ticket, steps: ready.map(s => s.id) })}>
        {ready.length > 1 ? '继续这些步骤' : ready[0].label === '后台整理' ? '只继续整理' : '继续' + ready[0].label}
      </button>}
      {settings && item.steps.some(step => step.state === 'authorization') &&
        <button type="button" className="companion-button" onClick={settings}>核对权限</button>}
      <button type="button" className="companion-button is-plain" disabled={pending}
        onClick={() => void act({ ...base, action: 'keep' })}>保持暂停</button>
    </div> : (retryPause || mayReview) && <div className="pi-matter-pause__actions">
      {retryPause && <button type="button" className="companion-button" disabled={pending}
        onClick={() => void act({ ...base, action: 'pause' })}>再次暂停</button>}
      {mayReview && <button type="button" className="companion-button" disabled={pending}
        onClick={() => void act({ ...base, action: 'preview' })}>核对后继续</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function PersonalMatterPauseCards({ view, run, settings, target }: Props & { target?: PersonalMatterPauseTarget }) {
  const item = targetView(view, target);
  return item ? <PauseCard key={item.target.kind + ':' + item.target.id} item={item} run={run} settings={settings}/> : null;
}

export function PersonalMatterPauseButton({ view, run, settings, target, paused, disabled }: Props & {
  target: PersonalMatterPauseTarget;
  paused: boolean;
  disabled?: boolean;
}) {
  const { act, pending, error } = usePauseAction(run);
  const item = targetView(view, target);
  if (item && item.phase !== 'resumed' && item.phase !== 'closed')
    return <PauseCard item={item} run={run} settings={settings}/>;
  return <>
    <button type="button" className="companion-button is-primary" disabled={disabled || pending}
      onClick={() => void act({ op: 'matterPause', target, action: paused ? 'preview' : 'pause' })}>
      {paused ? '核对后继续' : '暂停整个事项'}
    </button>
    {error && <small className="companion-error" role="alert">{error}</small>}
  </>;
}
