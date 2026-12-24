// Public, bounded projection only. Never forward a Pi message or tool payload over this API.
export type TraceRow = {
  id: string;
  turn: number;
  kind: 'system' | 'user' | 'context' | 'assistant' | 'tool' | 'child';
  label: string;
  text: string;
  at: number;
  durationMs?: number;
  error?: boolean;
  running?: boolean;
  detail?: string;
  messageId?: string;
  childId?: string;
  depth?: number;
  /** Validated input token total and cache-read count for a model step. */
  usage?: { inputTokens: number; cachedTokens: number };
};
