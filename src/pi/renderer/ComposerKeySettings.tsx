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
    newline: ['换行快捷键', '在光标处换行，保留草稿'],
  };
  return (
    <>
      <div className="pref-row pi-input-mode" data-pref-anchor="跟进消息行为">
        <span>
          跟进消息行为
          <small>任务运行时，按 {enterChords[keys.send]} 或点击发送。引导命令调整当前任务，排队命令等下一轮。</small>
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
      {inputActions.map(action => (
        <label key={action} className="pref-row pi-input-binding" data-pref-anchor={actions[action][0]}>
          <span>{actions[action][0]}<small>{actions[action][1]}</small></span>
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
      <div className="pref-row pi-input-reset">
        <span><small>选择已占用的组合会交换两个操作。⌘ 也可用 Ctrl 代替。</small></span>
        <button type="button" disabled={disabled || inputActions.every(key => keys[key] === defaultComposerKeys[key])}
          onClick={() => save(defaultComposerKeys)}>恢复输入快捷键</button>
      </div>
    </>
  );
}
