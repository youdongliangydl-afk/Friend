import { useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile } from '../shared';
import { effortPreview, flags, usesLevels } from './model-picker-options';

type Props = {
  profile: Profile;
  choice?: string;
  disabled: boolean;
  advisor?: boolean;
  children?: ReactNode;
  commit: (choice: string) => void;
};

// Pointer motion previews locally. Only release or a keyboard action changes the binding.
export function PickerStrength({ profile, choice, disabled, advisor, children, commit }: Props) {
  const [trial, setTrial] = useState<number>();
  const dragging = useRef(false);
  const { levels, effective, stale, index, value, title } = effortPreview(profile, choice, trial);
  const graded = usesLevels(profile);
  const adjustable = graded && levels.length > 1;
  if (!stale && !choice && !adjustable && (graded || !levels.length)) return children ?? null;
  const hasValue = trial !== undefined || index >= 0;
  const ratio = adjustable && hasValue ? value / (levels.length - 1) : 0;
  function end(input: HTMLInputElement) {
    if (!dragging.current) return;
    dragging.current = false;
    setTrial(undefined);
    const at = input.valueAsNumber;
    if (!disabled && index !== at && levels[at]) commit(levels[at]);
  }
  return (
    <section className="pmp-effort" data-tier={hasValue ? levels[value]?.toLowerCase() : undefined}
      data-choice={choice ?? ''} style={{
        '--pmp-ratio': ratio, '--pmp-purple': 280 + 22 * ratio,
      } as CSSProperties}>
      <div className="pmp-effort-title">
        <strong aria-live="polite">{title}</strong>
        {choice && <button type="button" className="pmp-default" disabled={disabled}
          onClick={() => commit('')} title="恢复默认" aria-label={advisor ? '恢复顾问默认' : '恢复默认'}>
          <Icon name="history" size={14} />
        </button>}
      </div>
      {children}
      {stale ? <p role="alert">请恢复默认后重新选择。</p> : adjustable ? (
        <div className="pmp-scale" data-unset={!hasValue || undefined}>
          <div className="pmp-track" aria-hidden="true">
            <div className="pmp-fill" />
            <div className="pmp-ticks">
              {levels.map((level, at) => <i key={level} data-filled={hasValue && at <= value} />)}
            </div>
          </div>
          <input type="range" min={0} max={levels.length - 1} step={1} value={value}
            disabled={disabled} aria-label={advisor ? '顾问思考强度' : '推理等级'}
            title={title} aria-valuetext={title} data-levels={JSON.stringify(levels)}
            onPointerDown={event => {
              if (event.button === 0) {
                dragging.current = true;
                event.currentTarget.setPointerCapture(event.pointerId);
              }
            }}
            onPointerCancel={() => {
              dragging.current = false;
              setTrial(undefined);
            }}
            onLostPointerCapture={event => end(event.currentTarget)}
            onPointerUp={event => end(event.currentTarget)}
            onChange={event => {
              const at = event.currentTarget.valueAsNumber;
              if (dragging.current) setTrial(at);
              else if (levels[at] && at !== index) commit(levels[at]);
            }} />
        </div>
      ) : !graded && levels.length > 0 ? (
        <div className="pmp-flags" role="group" aria-label="思考模式">
          {levels.map(level => <button key={level} type="button" disabled={disabled}
            aria-pressed={effective === level} onClick={() => commit(level)}>{flags[level]}</button>)}
        </div>
      ) : null}
    </section>
  );
}
