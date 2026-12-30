import {
  composerKeys, defaultComposerKeys, enterChords, inputActions, rebindComposer,
  type ComposerKeys, type EnterChord,
} from '../composer-keys';
import type { Settings } from '../shared';
import './composer-key-settings.css';

export function ComposerKeySettings({ settings, disabled, save, choose }: {
  settings: Settings;
  disabled: boolean;
  save: (keys: ComposerKeys) => void;
  choose: (mode: Settings['defaultMode']) => void;
}) {
  const keys = composerKeys(settings);
  const modes = { steer: '引导命令', followUp: '排队命令' } as const;
  const actions = {
    send: ['发送快捷键', '运行时使用' + modes[settings.defaultMode]],
    alternate: ['临时切换跟进方式', '仅本次使用' + modes[settings.defaultMode === 'steer' ? 'followUp' : 'steer']],
    newline: ['换行快捷键'],
  };
  return (
    <>
      <div className="pref-block-head pi-input-reset">
        <h2>输入快捷键</h2>
        <button type="button" className="pref-block-action" disabled={disabled || inputActions.every(key => keys[key] === defaultComposerKeys[key])}
          onClick={() => save(defaultComposerKeys)}>恢复默认</button>
      </div>
      <div className="pref-block-rows pi-key-rows">
      <div className="pref-row pi-input-mode" data-pref-anchor="跟进消息行为">
        <span>
          跟进消息行为
        </span>
        <div className="pi-followup-choices" role="radiogroup" aria-label="跟进消息行为">
          {(['steer', 'followUp'] as const).map(mode => (
            <label key={mode}>
              <input
                name="pi-settings-queue"
                type="radio"
                checked={settings.defaultMode === mode}
                disabled={disabled}
                onChange={() => choose(mode)}
              />
              {modes[mode]}
            </label>
          ))}
        </div>
      </div>
      {(['send', 'newline', 'alternate'] as const).map(action => (
        <label key={action} className="pref-row pi-input-binding" data-pref-anchor={actions[action][0]}>
          <span title={actions[action][1]}>{actions[action][0]}</span>
          <select
            aria-label={actions[action][0]}
            disabled={disabled}
            value={keys[action]}
            onChange={event => save(rebindComposer(keys, action, event.target.value as EnterChord))}
          >
            {Object.entries(enterChords).map(([value, label]) => {
              const owner = inputActions.find(item => item !== action && keys[item] === value);
              return <option key={value} value={value}>{label}{owner ? ' · 交换' + actions[owner][0] : ''}</option>;
            })}
          </select>
        </label>
      ))}
      </div>
    </>
  );
}
