import { conversationTags } from './conversation-draft';

// The saved draft still carries explicit delimiters. Only the Personal textarea
// projects them away. Selection, native composition, and scrolling all use the
// same visible text as the highlight layer.
export function conversationEditor(owner: string, body: string, personal: boolean) {
  const rows = conversationTags(owner, body);
  let text = body;
  if (personal && rows.length) {
    let from = 0;
    text = '';
    for (const row of rows) {
      text += body.slice(from, row.start);
      from = row.end;
      row.start = text.length;
      text += row.tag.slice(2, -1);
      row.end = text.length;
    }
    text += body.slice(from);
  }

  // Re-encode only untouched spans, never other occurrences of a title.
  // Editing through a name leaves ordinary text and removes the binding.
  function slice(start: number, end: number) {
    if (!personal || !rows.length) return text.slice(start, end);
    let value = '';
    for (const row of rows) {
      if (row.start < start || row.end > end) continue;
      value += text.slice(start, row.start) + row.tag;
      start = row.end;
    }
    return value + text.slice(start, end);
  }

  function write(next: string, caret?: number, inserted?: string | null) {
    if (!personal || !rows.length) return next;
    // Anchor the unchanged suffix to the caret. Equal text inserted before
    // a reference must not steal that reference from the original position.
    let start = 0, oldEnd = text.length, newEnd = next.length;
    if (caret !== undefined && text.endsWith(next.slice(caret))) {
      oldEnd -= next.length - caret;
      newEnd = caret;
      // A selection replaced with plain text may start with the very same
      // title. Do not infer an unchanged reference from a matching prefix.
      if (inserted && next.slice(0, caret).endsWith(inserted)) {
        const at = caret - inserted.length;
        if (at <= oldEnd && text.startsWith(next.slice(0, at)))
          return slice(0, at) + inserted + slice(oldEnd, text.length);
      }
    }
    while (start < oldEnd && start < newEnd && text[start] === next[start]) start++;
    while (oldEnd > start && newEnd > start && text[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    return slice(0, start) + next.slice(start, newEnd) + slice(oldEnd, text.length);
  }

  return { rows, text, write, slice };
}
