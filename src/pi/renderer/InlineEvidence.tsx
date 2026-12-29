import { Fragment } from 'react';
import { Icon } from '../../renderer/Icons';
import { PDF_VERIFICATION_MAX_PAGES } from '../verification-receipt';
import type { verificationLinks } from './verification-evidence';
import type { ReaderEntry } from './delivery-reader';
import { lineLabel } from './PersonalMaterials';

export function InlineEvidence({ text, links, open }: {
  text: string; links: ReturnType<typeof verificationLinks>; open: (entry: ReaderEntry, trigger: HTMLElement) => void;
}) {
  const citations = new Map<number, {entry: ReaderEntry; label: string; hint: string}[]>();
  for (const { pin, entry } of links) {
    if (!entry || pin.disposition === 'superseded' || (pin.page && pin.page > PDF_VERIFICATION_MAX_PAGES)) continue;
    for (const {end, lines, paragraph} of pin.locations ?? []) {
      if (!Number.isSafeInteger(end) || end < 1 || end > text.length || (!pin.page && !lines?.length)) continue;
      const location = pin.page ? '第 ' + pin.page + ' 页' : paragraph ? '第 ' + paragraph + ' 段' : lineLabel(lines);
      const label = pin.label + ' · ' + location;
      const group = citations.get(end) ?? [];
      group.push({ label, entry: {...entry, sourceLine:lines?.[0]}, hint:lines?.length ? lineLabel(lines) : label });
      citations.set(end, group);
    }
  }
  if (!citations.size) return text;
  const ends = [...new Set([...citations.keys(), text.length])].sort((a,b) => a - b);
  return ends.map((end, i) => <Fragment key={end}>
    {text.slice(ends[i-1] ?? 0, end)}
    {citations.get(end)?.map(({entry, label, hint}, index) =>
      <button type="button" className="pa-pin" key={index} title={hint}
        onClick={event => open(entry, event.currentTarget)}>{label} <Icon name="forward" size={12}/></button>)}
  </Fragment>);
}
