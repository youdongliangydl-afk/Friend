// Enter chords belong to the composer. They are reserved by the app shortcut registry.
export const enterChords = {
  enter: 'Enter',
  shiftEnter: '⇧ Enter',
  modEnter: '⌘ Enter',
  modShiftEnter: '⌘ ⇧ Enter',
  altEnter: '⌥ Enter',
  altShiftEnter: '⌥ ⇧ Enter',
  modAltEnter: '⌘ ⌥ Enter',
  modAltShiftEnter: '⌘ ⌥ ⇧ Enter',
} as const;
export type EnterChord = keyof typeof enterChords;
export const inputActions = ['send', 'alternate', 'newline'] as const;
export type InputAction = (typeof inputActions)[number];
export type ComposerKeys = Record<InputAction, EnterChord>;

export const defaultComposerKeys: ComposerKeys = {
  send: 'enter', alternate: 'modShiftEnter', newline: 'shiftEnter',
};
export function composerKeys(settings?: { desktop?: { composerKeys?: ComposerKeys; sendKey?: string } }): ComposerKeys {
  const prefs = settings?.desktop;
  if (prefs?.composerKeys) return prefs.composerKeys;
  return prefs?.sendKey === 'modEnter'
    ? { ...defaultComposerKeys, send: 'modEnter', newline: 'enter' }
    : defaultComposerKeys;
}
export function validComposerKeys(value: unknown): value is ComposerKeys {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== inputActions.length)
    return false;
  const keys = value as ComposerKeys;
  return inputActions.every(action => Object.hasOwn(value, action) && typeof keys[action] === 'string' &&
    Object.hasOwn(enterChords, keys[action])) && new Set(Object.values(value)).size === inputActions.length;
}
// A selection may swap two actions. Save the whole binding as one preference.
export function rebindComposer(keys: ComposerKeys, action: InputAction, chord: EnterChord): ComposerKeys {
  const other = inputActions.find(item => keys[item] === chord);
  return { ...keys, ...(other && { [other]: keys[action] }), [action]: chord };
}

type Stroke = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey' | 'isComposing' | 'keyCode' | 'defaultPrevented'>;
export function inputAction(keys: ComposerKeys, event: Stroke): InputAction | undefined {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      (event.metaKey && event.ctrlKey)) return;
  const mod = event.metaKey || event.ctrlKey;
  const alt = event.altKey;
  const chord: EnterChord = mod
    ? alt
      ? event.shiftKey ? 'modAltShiftEnter' : 'modAltEnter'
      : event.shiftKey ? 'modShiftEnter' : 'modEnter'
    : alt
      ? event.shiftKey ? 'altShiftEnter' : 'altEnter'
      : event.shiftKey ? 'shiftEnter' : 'enter';
  return inputActions.find(action => keys[action] === chord);
}

/** Expanded editing reserves plain Enter for paragraphs, except when selecting
 * a result. The session's saved bindings remain unchanged in compact mode. */
export function draftAction(keys: ComposerKeys, event: Stroke, expanded: boolean, choosing: boolean) {
  const action = inputAction(keys, event);
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.altKey || (event.metaKey && event.ctrlKey)) return action;
  if (event.metaKey || event.ctrlKey) return expanded && !event.shiftKey ? 'send' : action;
  if (choosing && !event.shiftKey) return 'send';
  return expanded ? 'newline' : action;
}
