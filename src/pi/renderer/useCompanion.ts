import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionAlert, CompanionRef, CompanionRun, CompanionView, Goal, Preparation } from '../companion-contract';
import type { Message } from '../shared';
import type { MainHit } from './handoff-projection';
import { goalRecaps, type RecapEntry } from './goal-recap';
import { personalMatches } from './personal-matter-view';

export const personalPages = [
  { id: 'chat', label: '主对话', icon: 'chat' },
  { id: 'prepared', label: '为你准备', icon: 'smart' },
  { id: 'matters', label: '我的事项', icon: 'plan' },
  { id: 'about', label: '关于你', icon: 'single' },
] as const;

export type PersonalDestination = typeof personalPages[number]['id'];
export function companionReference(item: Preparation | Goal): CompanionRef {
  return { kind: 'sessionId' in item ? 'preparation' : 'goal', id: item.id, version: item.version };
}

export function parseCompanionReference(value: unknown): CompanionRef | undefined {
  if (!value || typeof value !== 'object') return;
  const { kind, id, version } = value as Partial<CompanionRef>;
  if ((kind === 'preparation' || kind === 'goal') && typeof id === 'string' && !!id &&
      typeof version === 'number' && Number.isSafeInteger(version) && version > 0) return { kind, id, version };
}

export function resolveCompanionReference(view?: CompanionView, ref?: CompanionRef) {
  if (ref?.kind === 'preparation') return view?.preparations.find(item => item.id === ref.id && item.state === 'adopted');
  if (ref?.kind === 'goal') return view?.goals.find(item => item.id === ref.id);
}

type ViewResult = { owner: string; view?: CompanionView; error?: string };

/** Applies only results from the current owner and keeps overlapping broadcasts in revision order. */
export function useCompanion(owner?: string) {
  const liveOwner = useRef(owner);
  liveOwner.current = owner;
  const latest = useRef<{ view: CompanionView; order: number } | undefined>(undefined);
  const order = useRef(0);
  const [result, setResult] = useState<ViewResult>();

  const run = useCallback<CompanionRun>(async command => {
    if (!owner || owner !== liveOwner.current) throw Error('个人助理已切换，请重新打开。');
    const previous = latest.current?.view;
    const revision = previous?.owner === owner ? previous.revision : undefined;
    const requestOrder = ++order.current;
    const view = await window.friendPi.companion({
      owner, command, ...(command.op !== 'view' && revision !== undefined && { revision }),
    });
    if (view.owner !== owner || liveOwner.current !== owner) throw Error('个人助理已切换，请重新打开。');
    // Never retain material previews or selection tickets in the shared view cache.
    if (command.op === 'invitationEvidence' || command.op === 'outgoingRevise' || command.op === 'sensePreview' || command.op === 'materialPreview' || command.op === 'materialSelect' || command.op === 'materialClear')
      return view;
    const current = latest.current;
    if (current?.view.owner !== owner || view.revision > current.view.revision ||
      (view.revision === current.view.revision && requestOrder > current.order)) {
      latest.current = { view, order: requestOrder };
      setResult({ owner, view });
    }
    return view;
  }, [owner]);

  const refresh = useCallback(async () => {
    if (!owner) return;
    try {
      await run({ op: 'view' });
    } catch {
      if (liveOwner.current !== owner || latest.current?.view.owner === owner) return;
      setResult({ owner, error: '暂时无法加载个人助理资料。' });
    }
  }, [owner, run]);

  useEffect(() => {
    if (!owner) return;
    void refresh();
    return window.friendPi.companionChanged(() => { void refresh(); });
  }, [owner, refresh]);

  return {
    view: result?.owner === owner ? result?.view : undefined,
    error: result?.owner === owner ? result?.error : undefined,
    run,
    refresh,
  };
}

export type CompanionEntry =
  | { kind: 'adoption'; id: string; item: Preparation; at: number }
  | { kind: 'alert'; id: string; alert: CompanionAlert; at: number; recap?:RecapEntry['recap'] };

export function companionChatEntries(view?: CompanionView): CompanionEntry[] {
  if (!view) return [];
  const adopted = view.preparations.filter(item => item.state === 'adopted');
  const ids = new Set(adopted.map(item => item.id));
  const entries: CompanionEntry[] = adopted.map(item => ({
    kind: 'adoption', id: 'companion-adoption-' + item.id, item, at: item.adoptedAt ?? item.published,
  }));
  const recaps = goalRecaps(view);
  entries.push(...recaps.entries);
  for (const alert of view.alerts) {
    if (alert.goalRecap || recaps.folded.has(alert.id)) continue;
    if (alert.category === 'adoption' && alert.target && ids.has(alert.target)) continue;
    entries.push({ kind: 'alert', id: 'companion-alert-' + alert.id, alert, at: alert.at });
  }
  return entries.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
}

export function companionEntryText(entry: CompanionEntry) {
  return entry.kind === 'adoption'
    ? entry.item.title + '已加入「我的事项」\n' + entry.item.body
    : entry.alert.title + '\n' + entry.alert.text;
}

/** Timeline-only messages carry stable anchors. The main-process chat log stays authoritative. */
export function mergeCompanionEntries(messages: Message[], entries: CompanionEntry[]): Message[] {
  if (!entries.length) return messages;
  const result: Message[] = [];
  let next = 0;
  function appendEntry(entry: CompanionEntry) {
    result.push({ id: entry.id, role: 'assistant', at: entry.at, text: companionEntryText(entry) });
  }
  for (const message of messages) {
    while (next < entries.length && entries[next].at < message.at) appendEntry(entries[next++]);
    result.push(message);
  }
  while (next < entries.length) appendEntry(entries[next++]);
  return result;
}

export type PersonalSearchRecord = MainHit & { matter?: { id: string; label: string }; report?: boolean; version?: number };

export function localDateValue(timestamp: number) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? '' : [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export function personalChatSearch(records: PersonalSearchRecord[], query: string, date: string,
  matter: string, reportsOnly: boolean): PersonalSearchRecord[] {
  return records.filter(record => (!date || localDateValue(record.at) === date) &&
    (!matter || record.matter?.id === matter) && (!reportsOnly || record.report) &&
    personalMatches(query, record.text, record.matter?.label ?? ''));
}
