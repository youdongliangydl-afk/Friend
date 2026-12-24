import { MAX_INLINE_MATERIAL_BYTES } from '../contracts';

export const LONG_PASTE_CHAR_THRESHOLD = 5000;

/** Pure classification used by the Composer before staging a long plain-text paste. */
export function longPasteDecision(text: string): 'inline' | 'attach' | 'too-large' {
  // UTF-8 bytes are never fewer than UTF-16 code units; cheaply reject giant clipboard text before scanning.
  if (text.length > MAX_INLINE_MATERIAL_BYTES) return 'too-large';
  let characters = 0;
  for (const _ of text) {
    if (++characters >= LONG_PASTE_CHAR_THRESHOLD) break;
  }
  if (characters < LONG_PASTE_CHAR_THRESHOLD) return 'inline';
  return new TextEncoder().encode(text).byteLength > MAX_INLINE_MATERIAL_BYTES ? 'too-large' : 'attach';
}
