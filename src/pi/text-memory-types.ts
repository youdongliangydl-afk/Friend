export type NoteScope = 'global' | 'project' | 'session';
export type NoteKind =
  | 'fact'
  | 'preference'
  | 'procedure'
  | 'checkpoint'
  | 'person'
  | 'commitment'
  | 'waiting';
export type NoteEvidence = { sid: string; entryId: string; text: string };
export type TextNote = {
  id: string;
  version: number;
  scope: NoteScope;
  scopeId: string;
  topic: string;
  kind: NoteKind;
  text: string;
  state: 'pending' | 'accepted';
  evidence: NoteEvidence[];
  updatedAt: number;
  sourceAt?: number;
  manual?: boolean;
  profile?: {
    sources: number;
    conversations: number;
    assistant: boolean;
  };
};
export type NotePatch = Omit<TextNote, 'id' | 'version' | 'updatedAt'> & { id?: string; version?: number };
export type NoteTurn = { entryId: string; role: 'user' | 'assistant'; text: string };
export type NoteInput = {
  explicitEntryId?: string;
  turns: NoteTurn[];
  existing: (Pick<TextNote, 'id' | 'topic' | 'text'> &
    Partial<Pick<TextNote, 'scope' | 'kind' | 'manual'>>)[];
};
export type NoteProposal = {
  topic: string;
  kind: NoteKind;
  text: string;
  entryIds: string[];
  scope: NoteScope;
  replaces?: string;
  promotes?: string;
  reinforces?: string;
};
export type NoteAction =
  | { op: 'list' }
  | { op: 'forget'; id: string; version: number }
  | { op: 'edit'; id: string; version: number; text: string };
export type NoteResult = { notes: TextNote[] };
