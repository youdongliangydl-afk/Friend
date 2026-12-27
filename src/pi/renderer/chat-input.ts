import type { MatterGroup } from './assistant-desk';
import type { MentionOption } from './mention-options';
import { matterName } from './personal-matter-view';

// The rail has already projected authorized titles and disambiguated siblings.
// Don't search the original task, file or conversation contents on this surface.
export function personalMentions(groups: readonly MatterGroup[], query: string): MentionOption[] {
  const fold = (text: string) => text.normalize('NFKC').toLowerCase();
  const terms = fold(query).trim().split(/\s+/u);
  const options: MentionOption[] = [];
  for (const group of groups) {
    if (group.key !== 'matter:' + group.id) continue;
    const label = matterName(group);
    const searchable = fold(label);
    if (!terms.every(term => searchable.includes(term))) continue;
    options.push({ key: group.key, value: group.key, group: '事项', label, kind: 'matter' });
    if (options.length === 5) break;
  }
  return options;
}

// Listen on the conversation sibling only. The composer itself owns its existing
// drop handler. Never treat text/URI drags or an unrelated pane as file grants.
export function listenForChatDrops(
  shell: HTMLElement, highlight: (active: boolean) => void, accept: (files: File[]) => void,
) {
  function over(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    highlight(true);
  }
  function leave(event: DragEvent) {
    if (!(event.relatedTarget instanceof Node && shell.contains(event.relatedTarget))) highlight(false);
  }
  function drop(event: DragEvent) {
    highlight(false);
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    event.stopPropagation();
    accept(Array.from(event.dataTransfer.files));
  }
  const end = () => highlight(false);
  shell.addEventListener('dragover', over);
  shell.addEventListener('dragleave', leave);
  shell.addEventListener('drop', drop);
  shell.ownerDocument.addEventListener('dragend', end);
  return () => {
    shell.removeEventListener('dragover', over);
    shell.removeEventListener('dragleave', leave);
    shell.removeEventListener('drop', drop);
    shell.ownerDocument.removeEventListener('dragend', end);
  };
}
