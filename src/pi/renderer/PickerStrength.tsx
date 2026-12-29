import { useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile } from '../shared';
import { effortPreview, flags, levelLabel, usesLevels } from './model-picker-options';

type Props = {
  profile: Profile;
  choice?: string;
  disabled: boolean;
  advisor?: boolean;
  commit: (choice: string) => void;
};

// The preview is local until pointer release. Keyboard adjustments commit immediately.
// The model's literal protocol choices determine both the scale and the submitted value.
export function PickerStrength({ profile, choice, disabled, advisor, commit }: Props) {
  const [trial, setTrial] = useState<number>();
  const dragging = useRef(false);
  const { levels, effective, stale, index, value, title, hue } = effortPreview(profile, choice, trial);
  const graded = usesLevels(profile);
  const adjustable = graded && levels.length > 1;
  const position = adjustable ? 100 * value / (levels.length - 1) + '%' : '0%';
  function end(input: HTMLInputElement) {
    if (!dragging.current) return;
    dragging.current = false;
    setTrial(undefined);
    const at = input.valueAsNumber;
    if (!disabled && index !== at && levels[at]) commit(levels[at]);
  }
  return (
    <section className="pmp-effort" data-graded={hue !== undefined || undefined}
      data-tier={levels[value]?.toLowerCase()} data-choice={choice ?? ''}
      style={{ '--effort-hue': hue, '--pmp-at': position } as CSSProperties}>
      <div className="pmp-effort-title">
        <span>{graded ? '思考强度' : '思考模式'}</span>
        {choice && <button type="button" className="pmp-default" disabled={disabled}
          onClick={() => commit('')} title="恢复默认" aria-label={advisor ? '恢复顾问默认' : '恢复默认'}>
          <Icon name="history" size={14} />
        </button>}
        {adjustable && !stale && <small>{value + 1} / {levels.length}</small>}
      </div>
      {stale ? <p role="alert">原配置已变更，请恢复默认后重新选择。</p> : adjustable ? (
        <div className="pmp-scale" data-dense={levels.length > 10 || undefined}>
          <strong aria-live="polite" title={title}>{title}</strong>
          <div className="pmp-track" aria-hidden="true">
            <div><span>{'✦　 ·　 ✧　 ·　 ✦　 ·　 ✧　 ·　 '.repeat(4)}</span></div>
            <i />
          </div>
          <input type="range" min={0} max={levels.length - 1} step={1} value={value}
            disabled={disabled} aria-label={advisor ? '顾问思考强度' : '推理等级'}
            title={title} aria-valuetext={title} data-levels={JSON.stringify(levels)}
            onPointerDown={e => {
              if (e.button === 0) {
                dragging.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
              }
            }}
            onPointerCancel={() => {
              dragging.current = false;
              setTrial(undefined);
            }}
            onLostPointerCapture={e => end(e.currentTarget)}
            onPointerUp={e => end(e.currentTarget)}
            onChange={e => {
              const at = e.currentTarget.valueAsNumber;
              if (dragging.current) setTrial(at);
              else if (levels[at] && at !== index) commit(levels[at]);
            }} />
          <div className="pmp-ranks" role="group" aria-label={advisor ? '顾问档位' : '主模型档位'}>
            {levels.map((level, at) => <button key={level} type="button" disabled={disabled}
              style={{ left: 100 * at / (levels.length - 1) + '%' }}
              aria-pressed={at === value} aria-label={levelLabel(profile, level)}
              title={levelLabel(profile, level)} onClick={() => commit(level)}>{at + 1}</button>)}
          </div>
        </div>
      ) : !graded && levels.length > 0 ? (
        <div className="pmp-flags" role="group" aria-label="思考模式">
          {levels.map(v => <button key={v} type="button" disabled={disabled} aria-pressed={effective === v}
            onClick={() => commit(v)}>{flags[v]}</button>)}
        </div>
      ) : <p>{graded && levels.length ? '当前配置只允许 ' + title + '。' : '此模型由服务商控制思考方式。'}</p>}
    </section>
  );
}
