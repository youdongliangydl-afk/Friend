import type { Grant, SourceKind } from './companion-contract';
import { personalCalendarSeparator } from './companion-calendar-scope';

/** Both panels and readers use the order of the saved, normalized scope. */
export function sourceObjects(kind: SourceKind, scope: string): string[] {
  if (!scope) return [];
  if (kind === 'lark') return scope.split('\n').map(line => line.trim()).filter(Boolean);
  if (kind === 'calendar') return scope.split(personalCalendarSeparator);
  return [scope];
}

export function watchedObjects(kind: SourceKind, grant: Grant): string[] {
  if (!grant.enabled || !grant.watch) return [];
  return sourceObjects(kind, grant.scope).filter(value =>
    (!grant.watchOnly || grant.watchOnly.includes(value)) &&
    (kind !== 'lark' || !grant.pausedLark?.includes(value.startsWith('oc_') ? 'chat' : 'document')));
}

export function validWatchSelection(kind: SourceKind, scope: string, items: unknown): items is string[] {
  const objects = sourceObjects(kind, scope);
  return (kind === 'lark' || kind === 'calendar') && objects.length > 0 && Array.isArray(items) && items.length <= objects.length &&
    new Set(items).size === items.length && Array.from(items).every(item => objects.includes(item));
}
