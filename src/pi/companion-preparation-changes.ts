import type { SourceSample } from './companion-contract';
import { compact, digest } from './companion-opportunities';

export type SeatCount = { people: number; seats: number; room?: string };
export type PreparationInvalidation = {
  source: string;
  before: SeatCount;
  after?: SeatCount;
  watchId?: string;
  latestId?: string;
};

const numeral = '(?<![.\\d])([0-9]{1,5})(?![.\\d])';
const registrations = new RegExp('(?:已|目前|共计|共有|现有|现已)?\\s*' + numeral +
  '\\s*(?:人|位)(?:已)?(?:报名|登记)|(?:已报名|报名人数|报名共|报名表共)(?:为|有|[:：])?\\s*' + numeral +
  '\\s*(?:人|位)', 'gu');
const capacity = new RegExp('([\\p{L}\\p{N}]{1,12}\\s*(?:厅|室))?\\s*(?:只有|仅有|有|容量为|容量[:：]|容量|可容纳)?\\s*' +
  numeral + '\\s*(?:个)?\\s*(?:座位|席位|座)(?!位)', 'gu');

function scopeBefore(text: string, index: number) {
  return text.slice(Math.max(0, index - 24), index).split(/[，,。；;\n]/u).at(-1) ?? '';
}

const uncertain = /预计|计划|可能|暂定|大概|大约|如果|假设|示例|不是|原先|之前|曾经/u;

function numbers(values: number[]) {
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : undefined;
}

export function seatCount(text: string, room?: string): SeatCount | undefined {
  const value = text.normalize('NFKC');
  const people = numbers(Array.from(value.matchAll(registrations)).flatMap(match =>
    uncertain.test(scopeBefore(value, match.index!)) ? [] : [Number(match[1] ?? match[2])]));
  if (people === undefined) return;
  const rooms = Array.from(value.matchAll(capacity)).flatMap(match => {
    const scope = scopeBefore(value, match.index!);
    // Spare seats and proposed changes are distinct from the venue's capacity.
    if (uncertain.test(scope) || /(?:还剩|余|还差|缺|增[加设]|加开|超[出过]|不超过|多出)\s*$/u.test(scope)) return [];
    return [{ room: match[1]?.replace(/\s+/gu, ''), seats: Number(match[2]) }];
  });
  const named = rooms.filter(option => option.room);
  const matching = room ? named.filter(option => option.room === room) : named.slice(0, 1);
  const chosen = matching[0]?.room;
  if (room && !chosen && named.length) return;
  const seats = numbers(chosen ? named.filter(option => option.room === chosen).map(option => option.seats)
    : rooms.filter(option => !option.room).map(option => option.seats));
  return seats === undefined ? undefined : { people, seats, ...(chosen && { room: chosen }) };
}

export const recommendationFingerprint = (sample: SourceSample) =>
  digest(sample.key, compact(sample.title + ' ' + sample.text));
