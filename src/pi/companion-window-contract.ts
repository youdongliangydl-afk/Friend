import type { appearanceValues } from './preferences';
import type { VoiceActionRequest, VoiceControlsResult, VoiceSignal } from './personal-voice-contract';

export const companionWindowModes = ['window', 'file', 'work', 'matter'] as const;
export type CompanionWindowMode = typeof companionWindowModes[number];
export type CompanionWindowChoice = { id: string; title: string; detail?: string };
export type CompanionWindowReference = CompanionWindowChoice & {
  kind: CompanionWindowMode;
  automatic?: boolean;
  excerpt?: string;
};
export type CompanionWindowMessage = { id: string; role: 'user' | 'assistant'; text: string; running?: boolean };
export type CompanionWindowView = {
  generation: number;
  privacyRevision?: number;
  open: boolean;
  owner?: string;
  shortcut: string;
  appearance?: ReturnType<typeof appearanceValues>;
  draft: string;
  messages: CompanionWindowMessage[];
  reference?: CompanionWindowReference;
};

export type CompanionWindowCommand = { op: 'view' } | ({ generation: number } & (
  | { op: 'draft'; text: string }
  | { op: 'send'; text: string; referenceId?: string }
  | { op: 'choices'; kind: Exclude<CompanionWindowMode, 'file'> }
  | { op: 'choose'; id: string }
  | { op: 'pickFile' }
  | { op: 'cancelChoices' | 'remove' | 'openMain' | 'close' }
));
export type CompanionWindowReply = {
  view: CompanionWindowView;
  choices?: CompanionWindowChoice[];
};
export type CompanionWindowVoiceCommand = VoiceActionRequest & { generation: number; referenceId?: string };
export interface CompanionWindowBridge {
  command(request: CompanionWindowCommand): Promise<CompanionWindowReply>;
  onChange(listener: () => void): () => void;
  personalVoice(request: CompanionWindowVoiceCommand): Promise<VoiceControlsResult>;
  voiceEvent(listener: (event: VoiceSignal) => void): () => void;
}

export const companionShortcut = 'Alt+Space';
export const companionDraftLimit = 180_000;

const modifiers = new Map([
  ['command', 'Command'], ['cmd', 'Command'], ['meta', 'Command'], ['super', 'Command'],
  ['control', 'Control'], ['ctrl', 'Control'], ['shift', 'Shift'],
  ['alt', 'Alt'], ['option', 'Alt'], ['commandorcontrol', 'Command'], ['cmdorctrl', 'Command'],
]);
const namedKeys = ['Space', 'Left', 'Right', 'Up', 'Down', 'Return', 'Tab', 'Backspace', 'Delete',
  'Escape', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Plus'];
const keyAliases = new Map([
  ...namedKeys.map(key => [key.toLowerCase(), key] as const),
  ['enter', 'Return'], ['esc', 'Escape'], ['comma', ','], ['period', '.'], ['minus', '-'],
]);

export function normalizeCompanionShortcut(value: unknown) {
  if (typeof value !== 'string' || value.length > 80) throw Error('请输入全局快捷键。');
  const parts = value.trim().split('+').map(part => part.trim().toLowerCase());
  const last = parts.pop() ?? '';
  const key = /^[a-z0-9]$|^f(?:[1-9]|1\d|20)$|^[,./;=`'\[\]\\-]$/u.test(last) ? last.toUpperCase() : keyAliases.get(last);
  const held = parts.map(part => modifiers.get(part));
  if (!parts.length || !key || held.some(part => !part) || new Set(held).size !== parts.length ||
      !held.some(part => part === 'Command' || part === 'Control' || part === 'Alt'))
    throw Error('请使用带有 ⌘、⌥ 或 ⌃ 的快捷键组合。');
  return ['Control', 'Alt', 'Shift', 'Command'].filter(modifier => held.includes(modifier)).concat(key).join('+');
}
