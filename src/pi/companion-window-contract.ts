import type { appearanceValues } from './preferences';
import type { FreefallActivity, FreefallSession, FreefallTicketPermission, VoiceAction } from './doro-mac-types';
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
export type OverlayDraft = {
  ticket: string; owner: string; text: string; attachments: string[]; dictationIds?: string[]; reference?: CompanionWindowReference;
};
export type OverlayOperation = Pick<FreefallActivity,
  'phase'|'token'|'app'|'title'|'action'|'uncertain'|'reason'|'expiresAt'|'voice'|
  'taskLabel'|'scopeLabel'|'modelLabel'|'allowOnce'|'input'|'allowSensitive'|
  'perception'|'perceptionOnly'|'perceptionRegion'|'ticket'>;
export type CompanionWindowView = {
  generation: number;
  privacyRevision?: number;
  open: boolean;
  owner?: string;
  shortcut: string;
  appearance?: ReturnType<typeof appearanceValues>;
  draft: string;
  dictationIds?: string[];
  messages: CompanionWindowMessage[];
  reference?: CompanionWindowReference;
  attachments?: CompanionWindowChoice[];
  operation?: OverlayOperation;
  session?: FreefallSession;
  ticketPermission?: FreefallTicketPermission;
};

export type OverlayLayout = 'editor' | 'call' | 'voice' | 'compact';
export type CompanionWindowCommand = { op: 'view' } | ({ generation: number } & (
  | { op: 'draft'; text: string; dictationIds?: string[] }
  | { op: 'send'; text: string; dictationIds?: string[]; referenceId?: string; attachmentIds?: string[] }
  | { op: 'resize'; height: number; layout: OverlayLayout }
  | { op: 'stopOperation' | 'reviewOperation' | 'allowPerception' | 'revokeSession' | 'revokeTicketPermission' | 'dismissTicket'; token: string }
  | { op: 'allowOperation'; token: string; rememberTicket?: true }
  | { op: 'chooseTicket'; token: string; choiceId: string }
  | { op: 'detach'; id: string }
  | { op: 'pasteImage'; data: Uint8Array; mime: string }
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
  dictate(request: VoiceAction & { generation: number }): Promise<{ text?: string; dictationId?: string }>;
  voiceEvent(listener: (event: VoiceSignal) => void): () => void;
}

export const companionShortcut = 'Alt+Space';
export const companionDraftLimit = 180_000;

type Rect = { x:number; y:number; width:number; height:number };
const widths = { editor: 720, call: 568, voice: 535, compact: 400 };

/** Keep the bottom edge stationary as new lines and references expand above it. */
export function overlayBounds(area: Rect, layout: OverlayLayout, height: number, current?: Rect, zoom = 1) {
  const width = Math.min(widths[layout], Math.max(1, area.width - 32));
  if (layout === 'voice' || current) {
    // BrowserWindow uses DIP. Round only after converting the CSS measurement.
    const h = Math.min(Math.max(layout === 'voice' ? 1 : 60, Math.ceil(height * zoom)), area.height);
    const x = current ? current.x + Math.round((current.width - width) / 2) : area.x + Math.round((area.width - width) / 2);
    const bottom = current ? current.y + current.height : area.y + area.height - Math.round(area.height * .18);
    return {
      x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bottom - h, area.y + area.height - h)),
      width, height: h,
    };
  }
  const space = Math.round(Math.min(185, area.height * (layout === 'compact' ? .07 : .18)));
  const h = Math.min(Math.max(60, Math.ceil(height)), Math.max(1, area.height - space - 12));
  return {x: area.x + Math.round((area.width - width) / 2), y: area.y + area.height - space - h, width, height:h};
}

export function overlayExcerpt(text: string) {
  return text.trim().split(/(?<=[。！？!?])|\n/u, 1)[0];
}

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
