import { useState } from 'react';
import type { DesktopPreferences } from '../preferences';
import type { Profile } from '../shared';
import { aliasKey, modelProvider, readAliases } from './profile-labels';
import './advisor-settings.css';

type Props = {
  prefs: DesktopPreferences;
  profiles: Profile[];
  busy: boolean;
  change: (patch: Partial<DesktopPreferences>) => void;
};

export function SettingsProfileSelect({
  label,
  hint,
  empty,
  beta,
  profiles,
  value,
  busy,
  change,
}: {
  label: string;
  hint: string;
  empty: string;
  beta?: boolean;
  profiles: Profile[];
  value: string;
  busy: boolean;
  change: (id: string) => void;
}) {
  const current = profiles.find((profile) => profile.id === value);
  const missing = !!value && !current;
  const aliases = readAliases();
  const name = (profile: Profile) => aliases[aliasKey(profile)] || profile.model;
  return (
    <label className="pref-row pref-profile-row" data-pref-anchor={label}>
      <span>
        {label}
        {beta && <span className="pref-beta">Beta</span>}
        <small>{hint}</small>
        {missing && <small className="pref-profile-warning">已选模型配置不存在，请重新选择。</small>}
        {current?.unlocking && <small className="pref-profile-warning">已选模型解锁中。</small>}
        {current?.locked && !current.unlocking && (
          <small className="pref-profile-warning">已选模型待解锁。</small>
        )}
      </span>
      <select
        aria-label={label}
        title={current ? `${current.model} · ${modelProvider(current)}` : undefined}
        value={value}
        disabled={busy}
        onChange={(event) => {
          const id = event.target.value;
          if (!id || profiles.some((profile) => profile.id === id && !profile.locked && !profile.unlocking)) {
            change(id);
          }
        }}
      >
        <option value="">{empty}</option>
        {missing && (
          <option value={value} disabled>
            模型已缺失
          </option>
        )}
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id} disabled={profile.locked || profile.unlocking}>
            {name(profile)}
            {profiles.some((other) => other.id !== profile.id && name(other) === name(profile))
              ? ' · ' + modelProvider(profile)
              : ''}
            {profile.unlocking ? '（解锁中）' : profile.locked ? '（待解锁）' : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

function NumberStepper({
  label,
  hint,
  value,
  min,
  max,
  unit,
  busy,
  change,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  busy: boolean;
  change: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const parsed = draft?.trim() ? Number(draft) : value;
  const number = Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.round(parsed))) : value;
  function commit(next: number) {
    setDraft(undefined);
    if (!busy && next !== value) change(next);
  }
  return (
    <div className="pref-row pref-number-row" data-pref-anchor={label}>
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      <div className="pref-number-controls">
        <div className="pref-number-stepper">
          <button
            type="button"
            aria-label={`减少${label}`}
            disabled={busy || number <= min}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => commit(Math.max(min, number - 1))}
          >
            −
          </button>
          <input
            type="number"
            aria-label={label}
            min={min}
            max={max}
            step={1}
            disabled={busy}
            value={draft ?? value}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => commit(number)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.currentTarget.blur();
              } else if (event.key === 'Escape') {
                setDraft(undefined);
                event.stopPropagation();
              }
            }}
          />
          <button
            type="button"
            aria-label={`增加${label}`}
            disabled={busy || number >= max}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => commit(Math.min(max, number + 1))}
          >
            +
          </button>
        </div>
        <span className="pref-number-unit">{unit}</span>
      </div>
    </div>
  );
}

const modeHints: Record<DesktopPreferences['advisorMode'], string> = {
  demand: '主模型在需要时主动咨询顾问。',
  steps: '按设定的执行步数自动发起审阅。',
  timer: '按设定的时间间隔自动发起审阅。',
};

export function AdvisorSettings({ prefs, profiles, busy, change }: Props) {
  const [showHelp, setShowHelp] = useState(false);
  return (
    <>
      <section className="pref-block">
        <h2>顾问与默认模型</h2>
        <div className="pref-block-rows">
          <label className="pref-row" data-pref-anchor="顾问">
            <span>
              顾问<span className="pref-beta">Beta</span>
              <small>
                所选顾问会收到当前分支的对话、工具结果和支持的附件，单独计入模型用量。顾问只提供建议，不能执行操作。
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="pref-switch"
              aria-label="顾问"
              checked={prefs.advisorEnabled}
              disabled={busy}
              onChange={(event) => change({ advisorEnabled: event.target.checked })}
            />
          </label>
          <SettingsProfileSelect
            label="默认顾问模型"
            hint="仅用于新建普通对话。"
            empty="无"
            profiles={profiles}
            value={prefs.advisorProfileId}
            busy={busy}
            change={(advisorProfileId) => change({ advisorProfileId })}
          />
        </div>
      </section>
      <section className="pref-block">
        <h2>介入方式与超时</h2>
        <div className="pref-block-rows">
          <div className="pref-row pref-advisor-mode" data-pref-anchor="顾问介入方式">
            <span>
              顾问介入方式
              <button
                type="button"
                className="pref-info"
                aria-label="顾问介入方式帮助"
                aria-expanded={showHelp}
                aria-controls="advisor-mode-help"
                title="顾问介入方式说明"
                onClick={() => setShowHelp((value) => !value)}
              >
                i
              </button>
              <small>{modeHints[prefs.advisorMode]}</small>
              <small id="advisor-mode-help" hidden={!showHelp} className="pref-mode-help">
                主模型每次回复算一步，同时调用多个工具仍算一步。新消息会重新计数。按步数审阅会等待顾问，按时间审阅在后台进行。定期审阅时不再由主模型主动咨询。
              </small>
            </span>
            <select
              aria-label="顾问介入方式"
              value={prefs.advisorMode}
              disabled={busy}
              onChange={(event) =>
                change({ advisorMode: event.target.value as DesktopPreferences['advisorMode'] })
              }
            >
              <option value="demand">主模型按需调用</option>
              <option value="steps">按步数定期审阅</option>
              <option value="timer">按时间定期审阅</option>
            </select>
          </div>
          {prefs.advisorMode === 'steps' && (
            <NumberStepper
              label="审阅间隔步数"
              value={prefs.advisorSteps}
              min={1}
              max={100}
              unit="步"
              busy={busy}
              change={(advisorSteps) => change({ advisorSteps })}
            />
          )}
          {prefs.advisorMode === 'timer' && (
            <NumberStepper
              label="审阅间隔秒数"
              value={prefs.advisorSeconds}
              min={10}
              max={3600}
              unit="秒"
              busy={busy}
              change={(advisorSeconds) => change({ advisorSeconds })}
            />
          )}
          <NumberStepper
            label="单次咨询超时"
            hint="顾问未在此时间内返回时，主模型继续执行。"
            value={prefs.advisorTimeoutSeconds}
            min={5}
            max={3600}
            unit="秒"
            busy={busy}
            change={(advisorTimeoutSeconds) => change({ advisorTimeoutSeconds })}
          />
        </div>
      </section>
    </>
  );
}
