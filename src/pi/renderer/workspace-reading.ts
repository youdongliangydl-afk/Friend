import type { ConversationReading } from './conversation-reading';

// Store only anchors (never message bodies) in this window. An ordinary
// conversation can unmount when Personal is selected or Work shows a file.
export class WorkspaceReading {
  private slots = new Map<string, {current: ConversationReading | undefined}>();
  constructor(private readonly limit = 80) {}

  forSession(id: string) {
    const prior = this.slots.get(id);
    if (prior) return prior;
    if (this.slots.size >= this.limit) this.slots.delete(this.slots.keys().next().value!);
    const slot = { current: undefined as ConversationReading | undefined };
    this.slots.set(id, slot);
    return slot;
  }

  delete(id: string) { this.slots.delete(id); }

  retain(visible: ReadonlySet<string>) {
    for (const id of this.slots.keys()) if (!visible.has(id)) this.slots.delete(id);
  }
}
