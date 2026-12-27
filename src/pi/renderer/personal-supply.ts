import type { PersonalDecision } from '../personal-board-contract';

export function matchSupply(
  decisions: readonly PersonalDecision[],
  attachments: readonly string[],
  matterId?: string,
): PersonalDecision[] {
  return decisions.filter(
    (decision) =>
      (matterId === undefined || decision.matterId === matterId) &&
      supplyPairs(decision, attachments) !== undefined,
  );
}

export function supplyPairs(
  decision: PersonalDecision,
  attachments: readonly string[],
): { source: string; target: string }[] | undefined {
  if (
    decision.kind !== 'missing' ||
    decision.state !== 'pending' ||
    decision.canStopChecking === true ||
    !decision.paths?.length ||
    decision.paths.length !== attachments.length || attachments.length > 8
  ) {
    return undefined;
  }

  const candidates = new Map<string, string[]>();
  for (const source of attachments) {
    if (!isAbsolute(source)) continue;
    const name = normalizedBasename(source);
    if (!name) continue;
    const existing = candidates.get(name);
    if (existing) existing.push(source);
    else candidates.set(name, [source]);
  }

  const used = new Set<string>();
  const pairs: { source: string; target: string }[] = [];
  for (const target of decision.paths) {
    const sources = candidates.get(normalizedBasename(target));
    if (sources?.length !== 1 || used.has(sources[0])) return undefined;
    used.add(sources[0]);
    pairs.push({ source: sources[0], target });
  }
  return pairs;
}

function normalizedBasename(path: string): string {
  const normalized = path.normalize('NFC');
  const separator = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return normalized.slice(separator + 1);
}

function isAbsolute(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path);
}
