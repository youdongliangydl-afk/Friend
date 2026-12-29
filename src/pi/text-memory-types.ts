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
export type NoteOrigin = 'explicit' | 'corrected' | 'inferred';
export type NoteSource = {
  name: string;
  at?: number;
  sid?: string;
  entryId?: string;
  unavailable?: true;
};
export type NoteSourceLocation = { sid: string; entryId: string; messageId: string };
export type NoteSourceDetail = NoteSource & { text?: string; target?: NoteSourceLocation };
export type ForbiddenTopic = { id: string; topic: string; at: number };
export type ForbiddenTopicRule = ForbiddenTopic & {
  fingerprints: { words: string[]; minimum: number }[];
  releasedAt?: number;
};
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
  origin?: NoteOrigin;
  sources?: NoteSource[];
  profile?: {
    sources: number;
    conversations: number;
    assistant: boolean;
  };
};
export function noteOrigin(note: Pick<TextNote, 'origin' | 'manual' | 'version'>): NoteOrigin {
  return note.origin ?? (note.manual ? (note.version > 1 ? 'corrected' : 'explicit') : 'inferred');
}
export type NotePatch = Omit<TextNote, 'id' | 'version' | 'updatedAt' | 'evidence'> & {
  id?: string;
  version?: number;
  evidence?: NoteEvidence[];
};
export type NoteTurn = { entryId: string; role: 'user' | 'assistant'; text: string };
export type NoteInput = {
  explicitEntryId?: string;
  turns: NoteTurn[];
  existing: (Pick<TextNote, 'id' | 'topic' | 'text'> &
    Partial<Pick<TextNote, 'scope' | 'kind' | 'manual' | 'origin'>>)[];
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
  origin?: 'explicit' | 'inferred';
};
export type NoteAction =
  | { op: 'list' }
  | { op: 'sources'; id: string; version: number }
  | { op: 'add'; topic: string; text: string; kind: NoteKind }
  | { op: 'forget'; id: string; version: number }
  | { op: 'edit'; id: string; version: number; text: string; confirmInference?: true }
  | { op: 'previewForbid'; topic: string }
  | { op: 'forbidNote'; id: string; version: number; preview?: string }
  | { op: 'forbid'; topic: string; preview?: string }
  | { op: 'allow'; id: string };
export type NoteResult = {
  notes: TextNote[];
  forbidden: ForbiddenTopic[];
  sourceDetails?: NoteSourceDetail[];
  restriction?: { ids: string[]; preview: string };
};
