import { sourceRows } from './delivery-source-rows';
import type { Artifact } from './personal-objective-check-evidence';
import type { ObjectiveReview } from './personal-objective-check-schema';

type Citation = ObjectiveReview['basis'][number];
export interface Fact {
  key: string;
  value: string;
  artifact: Artifact;
  calculated: boolean;
}

// Exact arithmetic. Preserve nonnumeric strings and units, including leading
// zeroes in identifiers. Unknown formats never turn into guessed numbers.
const decimal = /^([+-]?)(0|[1-9]\d{0,23}|[1-9]\d{0,2}(?:,\d{3}){1,7})(?:\.(\d{1,8}))?$/u;
const scale = 100000000n;
function fixed(token: string) {
  const match = decimal.exec(token);
  if (match) return (match[1] === '-' ? -1n : 1n) *
    (BigInt(match[2].replaceAll(',', '')) * scale + BigInt((match[3] ?? '').padEnd(8, '0')));
}

function display(value: bigint) {
  const positive = value < 0n ? -value : value;
  const fraction = String(positive % scale).padStart(8, '0').replace(/0+$/u, '');
  return (value < 0n ? '-' : '') + String(positive / scale) + (fraction ? '.' + fraction : '');
}

function normalized(value: string) {
  const number = fixed(value);
  return number !== undefined ? display(number) : value.normalize('NFC');
}

/** No evaluation, column guessing, implicit filters, loose duplicate matching
 * or silent dropping of blank / invalid records. */
function calculate(artifact: Artifact, operation: NonNullable<Citation['aggregate']>) {
  const { path } = artifact;
  const text = artifact.pages.get(0);
  if (artifact.ref.kind !== 'input' || !path || !text || !/\.(csv|tsv|json)$/iu.test(path)) return;
  const { rows, complete } = sourceRows(path, text);
  if (!complete || !rows.length || (/\.json$/iu.test(path) && !rows[0].fields)) return;
  const labels = rows[0].fields ?? rows[0].cells;
  const data = rows[0].fields ? rows : rows.slice(1);
  if (!labels.length || labels.some(s => !s.trim()) || new Set(labels).size !== labels.length) return;
  if (operation.operation === 'count') return operation.column === undefined ? String(data.length) : undefined;
  if (!operation.column || !data.length) return;
  const index = labels.indexOf(operation.column);
  if (index < 0) return;
  const cells = data.map(row => row.cells[index]);
  if (cells.some(cell => !cell || !cell.trim() || cell === 'null' || cell !== cell.trim())) return;
  if (operation.operation === 'distinct') return String(new Set(cells).size);
  let total = 0n;
  for (const cell of cells) {
    const value = fixed(cell);
    if (value === undefined) return;
    total += value;
  }
  return display(total);
}

/** Check boundaries in the underlying text, not just in the supplied excerpt.
 * A reviewer cannot turn a quote cut out of 157 or −57.8% into a fact of 57. */
function literal(text: string, quote: string, value: string) {
  const word = /[a-zA-Z0-9_０-９]/u;
  const first = text.indexOf(quote);
  if (first < 0) return false;
  for (let from = 0; from <= quote.length - value.length;) {
    const at = quote.indexOf(value, from);
    if (at < 0) break;
    from = at + 1;
    const left = text.slice(Math.max(0, first + at - 2), first + at);
    const right = text.slice(first + at + value.length, first + at + value.length + 2);
    if ((word.test(value[0]) && word.test(left.at(-1) ?? '')) ||
        (word.test(value.at(-1)!) && word.test(right[0] ?? ''))) continue;
    if (/\d/u.test(value) && (/[+\-−＋－]$|\d[.,．]$/u.test(left) || /^(?:[%％]|[.,．]\d)/u.test(right))) continue;
    return true;
  }
  return false;
}

export function citationFact(citation: Citation, artifact: Artifact): Fact | 'reference' | undefined {
  const { page, key, quote, value, aggregate } = citation;
  const text = artifact.pages.get(page ?? 0);
  if (page !== undefined && (!text || !quote)) return;
  if (artifact.ref.kind === 'input' && !artifact.pages.has(0)) return;
  if (quote !== undefined && (!quote.trim() || !text?.includes(quote) ||
      ((/^\d|\d$/u.test(quote)) && !literal(text, quote, quote)))) return;
  if (key === undefined && value === undefined && !aggregate) return 'reference';
  if (!key?.trim() || key.trim() !== key || !text) return;
  if (aggregate) {
    if (quote !== undefined || value !== undefined || page !== undefined) return;
    const computed = calculate(artifact, aggregate);
    if (computed !== undefined) return { artifact, key, value: computed, calculated: true };
    return;
  }
  if (!quote || !value || !value.trim() || value.trim() !== value || !literal(text, quote, value)) return;
  return { artifact, key, value: normalized(value), calculated: false };
}

/** Only a single, directly checked source value can resolve a disagreement.
 * The majority of the generated documents carries no authority. */
export function compareFacts(facts: readonly Fact[]) {
  const byKey = new Map<string, Fact[]>();
  for (const fact of facts) {
    const key = fact.key.normalize('NFC');
    const group = byKey.get(key) ?? [];
    group.push(fact);
    byKey.set(key, group);
  }
  const repair = new Map<string, string>();
  const conflicts: string[] = [];
  const basis: string[] = [];
  for (const [key, group] of byKey) {
    const sources = group.filter(f => f.artifact.ref.kind === 'input');
    const values = new Set(group.map(f => f.value));
    const source = new Set(sources.map(f => f.value));
    if (values.size === 1) {
      const method = sources.some(f => f.calculated) ? '原表复算' : sources.length ? '原始材料' : '成果原文';
      basis.push(key + '为' + group[0].value + '（' + method + '）');
      continue;
    }
    if (source.size !== 1 || group.some(f => f.artifact.ref.kind === 'web')) {
      conflicts.push('「' + key + '」存在不同结果，尚无法确认应采用的口径。');
      continue;
    }
    for (const { artifact, value } of group) {
      if (source.has(value)) continue;
      repair.set(artifact.ref.taskId, '「' + artifact.ref.label + '」中的「' + key +
        '」为' + value + '，与原始材料的' + sources[0].value + '不一致。');
    }
  }
  return { repair, conflicts, basis };
}
