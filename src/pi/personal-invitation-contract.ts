export type InvitationField = 'date' | 'time' | 'location' | 'recipient';

export interface InvitationEvidence {
  key: string;
  kind: 'mail' | 'calendar';
  label: string;
  detail: string;
  at?: number;
}

export interface InvitationIssue {
  kind: 'missing_date' | 'missing_time' | 'missing_location' | 'missing_calendar' | 'time_conflict' | 'source_conflict' | 'reservation_cancelled';
  field?: InvitationField;
  label: string;
  options?: { value: string; label: string; sourceKey?: string }[];
  proposedAt?: number;
  delayMinutes?: number;
  gapMinutes?: number;
}

export interface PersonalInvitation {
  id: string;
  anchor: string;
  outgoingAnchor?: string;
  at: number;
  version: number;
  title: string;
  status: 'review' | 'needs_input' | 'held';
  day?: string;
  activity?: string;
  recipient?: string;
  channel?: 'mail' | 'lark';
  meetingAt?: number;
  admissionAt?: number;
  location?: string;
  evidence: InvitationEvidence[];
  issues: InvitationIssue[];
  summary: string;
  body?: string;
  changes?: { field: InvitationField; before: string; after: string }[];
  previousBody?: string;
  privacy: 'omit_access_code'[];
}

type InvitationLocation = { id: string; version: number };

export type InvitationCommand = InvitationLocation & (
  | { op: 'invitationReply'; text: string }
  | { op: 'invitationEvidence'; key: string }
  | { op: 'invitationHold' | 'invitationResume' | 'invitationRestore' | 'invitationCalendar' }
);
