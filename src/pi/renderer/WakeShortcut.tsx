import { createContext, useContext, useRef, useState, type KeyboardEvent } from 'react';
import { normalizeCompanionShortcut } from '../companion-window-contract';
import { wakeConflict } from '../shortcut-conflicts';
import type { ShortcutBindings } from '../shortcuts';

export const ApplicationBindings = createContext<ShortcutBindings>({});

const symbols: Record<string, string> = { Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧' };
const special: Record<string, string> = {
  Space: 'Space', Enter: 'Return', NumpadEnter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End',
  PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Comma: ',', Period: '.', Minus: '-',
  Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Equal: '=', BracketLeft: '[', BracketRight: ']',
};
function shortcutFromKey(event: KeyboardEvent) {
  const modifiers = [
    event.metaKey && 'Command', event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift',
  ].filter(Boolean);
  const code = event.code;
  const key = special[code] ?? (/^Key[A-Z]$|^Digit[0-9]$/.test(code) ? code.at(-1) :
    /^F(?:[1-9]|1[0-9]|20)$/.test(code) ? code : undefined);
  if (!key || !(event.metaKey || event.ctrlKey || event.altKey)) return '';
  return [...modifiers, key].join('+');
}

type Props = {
  value: string;
  disabled: boolean;
  save: (shortcut: string) => Promise<unknown>;
  status?: string;
};
export function WakeShortcut({ value, disabled, save, status }: Props) {
  const bindings = useContext(ApplicationBindings);
  const keyButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<string>();
  const [recording, setRecording] = useState(false);
  const edit = draft !== undefined;
  let shortcut = value, conflict: string | undefined;
  if (edit && !recording) {
    try {
      shortcut = normalizeCompanionShortcut(draft);
      conflict = wakeConflict(shortcut, bindings);
    } catch (error) {
      conflict = error instanceof Error ? error.message : '快捷键无效。';
    }
  }
  function start() {
    setDraft('');
    setRecording(true);
    keyButton.current?.focus();
  }
  function cancel() {
    setDraft(undefined);
    setRecording(false);
    keyButton.current?.focus();
  }
  return (
    <div className="wake-shortcut" data-pref-anchor="全局快捷键" onKeyDown={event => {
      if (disabled || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (edit && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (!recording || (event.key === 'Tab' && !(event.metaKey || event.ctrlKey || event.altKey))) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || ['Meta', 'Control', 'Alt', 'Shift', 'AltGraph'].includes(event.key)) return;
      setDraft(shortcutFromKey(event));
      setRecording(false);
    }}>
      <div className="pref-row">
        <span>唤起悬浮窗</span>
        <button type="button" ref={keyButton} className={'wake-key' + (recording ? ' pi-shortcut-recording' : '')}
          aria-label="录入唤起悬浮窗快捷键" aria-pressed={recording} disabled={disabled}
          onClick={start} onBlur={() => { if (recording) setRecording(false); }}>
          {recording ? '请按下组合键' : shortcut.split('+').map(key => symbols[key] ?? key).join(' ')}
        </button>
      </div>
      {status && !edit && <p className="pref-key-conflict" role="alert">{status}</p>}
      {edit && <form onSubmit={async event => {
        event.preventDefault();
        if (!disabled && !recording && !conflict && await save(shortcut)) cancel();
      }}>
        {conflict && <p className="pref-key-conflict" role="alert">{conflict}</p>}
        <div className="wake-shortcut-actions">
          <input value={draft} aria-label="全局快捷键" placeholder="Option+Space" spellCheck={false} disabled={disabled}
            onFocus={() => setRecording(false)} onChange={event => setDraft(event.target.value)} />
          <button type="button" className="pi-button" disabled={disabled} onClick={cancel}>取消</button>
          {conflict ? <button type="button" className="pi-button pi-primary" disabled={disabled} onClick={start}>重新录入</button> :
            <button type="submit" className="pi-button pi-primary" disabled={disabled || recording}>保存</button>}
        </div>
      </form>}
    </div>
  );
}
