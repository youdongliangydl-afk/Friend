// Copy UI preferences once. Preserve the old application's data for rollback.
// Mark the upgrade complete so removing a draft or forgetting a selection never revives it.
const previousKeys = [
  '-pi-draft-attachments', '-pi-draft-pending', '-pi-draft-quotes', '-pi-hidden-models',
  '-pi-model-aliases', '-pi-model-order', '-pi-session', '-pi-sidebar-v1', '-pi-task-refs',
  '-pi-workspace-v1', ':panes', ':seen-replies', ':sidebar-organization-v1',
  '.pi.turn-marks.v1', '.pi.matter-material-stars.v1',
];

export function restoreBrandPreferences(store: Pick<Storage, 'getItem' | 'setItem'>) {
  const marker = 'friend:brand-upgrade-v1';
  if (store.getItem(marker)) return;
  for (const suffix of previousKeys) {
    const key = 'friend' + suffix;
    if (store.getItem(key) !== null) continue;
    const value = store.getItem('forest' + suffix);
    if (value !== null) store.setItem(key, value);
  }
  store.setItem(marker, 'done');
}
