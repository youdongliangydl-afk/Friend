import type { Message } from './shared';

type CheckStatus = 'passed' | 'failed' | 'unverified';
type Scalar = string | number;

export interface VerificationCheck {
  name: string;
  status: CheckStatus;
  kind?: string;
  expected?: Scalar;
  actual?: Scalar;
  detail?: string;
  error?: string;
  missing?: string[];
  rows?: number;
  columns?: number;
}

interface VerificationResult {
  path: string;
  sha256: string | null;
  size: number | null;
  format: string;
  verified: boolean;
  checks: VerificationCheck[];
}

const checkNames = new Set(['path', 'readable', 'size', 'sha256', 'content', 'requiredText']);
const formats = new Set(['docx', 'xlsx', 'pptx', 'json', 'csv', 'text', 'unknown']);
const checkFields = new Set([
  'name',
  'status',
  'kind',
  'expected',
  'actual',
  'detail',
  'error',
  'missing',
  'rows',
  'columns',
]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function scalar(value: unknown): value is Scalar {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function parseCheck(value: unknown): VerificationCheck | null {
  const input = record(value);
  if (
    !input ||
    typeof input.name !== 'string' ||
    !checkNames.has(input.name) ||
    !['passed', 'failed', 'unverified'].includes(input.status as string) ||
    Object.keys(input).some((key) => !checkFields.has(key)) ||
    (input.kind !== undefined && typeof input.kind !== 'string') ||
    (input.expected !== undefined && !scalar(input.expected)) ||
    (input.actual !== undefined && !scalar(input.actual)) ||
    (input.detail !== undefined && typeof input.detail !== 'string') ||
    (input.error !== undefined && typeof input.error !== 'string') ||
    (input.missing !== undefined && !strings(input.missing)) ||
    (input.rows !== undefined && (!integer(input.rows) || input.rows < 1)) ||
    (input.columns !== undefined && (!integer(input.columns) || input.columns < 1))
  )
    return null;
  const check = input as unknown as VerificationCheck;
  if (check.name === 'size' && check.expected !== undefined && !integer(check.expected)) return null;
  if (check.name === 'size' && check.actual !== undefined && !integer(check.actual)) return null;
  if (check.name === 'sha256' && check.expected !== undefined && !hash(check.expected)) return null;
  if (check.name === 'sha256' && check.actual !== undefined && !hash(check.actual)) return null;
  if ((check.name === 'readable' || check.name === 'content') && check.status === 'failed') {
    if (typeof check.error !== 'string') return null;
  }
  if (check.name === 'requiredText' && check.status === 'failed' && !check.missing?.length) return null;
  return check;
}

function failureText(check: VerificationCheck): string {
  switch (check.name) {
    case 'readable':
    case 'content':
      return `${check.name}: ${check.error ?? '校验失败'}`;
    case 'size':
    case 'sha256':
      return `${check.name}: expected ${String(check.expected)}, actual ${String(check.actual)}`;
    case 'requiredText':
      return `requiredText: 未找到 ${(check.missing ?? []).map((item) => JSON.stringify(item)).join(', ')}`;
    default:
      return `${check.name}: 校验失败`;
  }
}

export function parseVerification(message: Message): VerificationResult | null {
  if (
    message.role !== 'tool' ||
    message.tool !== 'verify_deliverable' ||
    message.running ||
    message.emptyFailure ||
    message.truncated
  )
    return null;
  let value: unknown;
  try {
    value = JSON.parse(message.text);
  } catch {
    return null;
  }
  const input = record(value);
  const required = [
    'path',
    'readable',
    'size',
    'sha256',
    'format',
    'verified',
    'summary',
    'checks',
    'failures',
    'unverified',
  ];
  if (
    !input ||
    Object.keys(input).length !== required.length ||
    required.some((key) => !Object.hasOwn(input, key)) ||
    typeof input.path !== 'string' ||
    !input.path ||
    typeof input.readable !== 'boolean' ||
    !(input.size === null || integer(input.size)) ||
    !(input.sha256 === null || hash(input.sha256)) ||
    typeof input.format !== 'string' ||
    !formats.has(input.format) ||
    typeof input.verified !== 'boolean' ||
    typeof input.summary !== 'string' ||
    !Array.isArray(input.checks) ||
    input.checks.length < 3 ||
    input.checks.length > checkNames.size ||
    !strings(input.failures) ||
    !strings(input.unverified)
  )
    return null;

  const checks: VerificationCheck[] = [];
  const names = new Set<string>();
  for (const raw of input.checks) {
    const check = parseCheck(raw);
    if (!check || names.has(check.name)) return null;
    names.add(check.name);
    checks.push(check);
  }
  if (!['path', 'readable', 'content'].every((name) => names.has(name))) return null;
  const readable = checks.find((check) => check.name === 'readable');
  const content = checks.find((check) => check.name === 'content');
  if (
    checks.find((check) => check.name === 'path')?.status !== 'passed' ||
    readable?.status !== (input.readable ? 'passed' : 'failed') ||
    (input.readable
      ? !integer(input.size) || !hash(input.sha256) || content?.kind !== input.format
      : input.size !== null || input.sha256 !== null || input.format !== 'unknown') ||
    (!input.readable &&
      checks.some(
        (check) => check.name !== 'path' && check.name !== 'readable' && check.status !== 'unverified',
      ))
  )
    return null;

  for (const check of checks) {
    if (check.status === 'passed' && (check.error || check.missing?.length)) return null;
    if (check.name === 'size' || check.name === 'sha256') {
      if (check.status === 'unverified') continue;
      const actual = check.name === 'size' ? input.size : input.sha256;
      if (check.actual !== actual || check.expected === undefined ||
          (check.status === 'passed') !== (check.expected === actual)) return null;
    }
  }
  const failures = checks.filter((check) => check.status === 'failed').map(failureText);
  const unverified = checks.filter((check) => check.status === 'unverified').map((check) => check.name);
  const verified = failures.length === 0 && unverified.length === 0;
  const summary = verified
    ? `${input.path} · ${input.format} · ${String(input.size)} 字节 · ${checks.length} 项检查通过`
    : [`${input.path} 未通过核验`, ...failures, ...unverified.map((name) => `${name} 未核实`)]
        .join(' · ')
        .slice(0, 1200);
  if (
    input.verified !== verified ||
    input.summary !== summary ||
    JSON.stringify(input.failures) !== JSON.stringify(failures) ||
    JSON.stringify(input.unverified) !== JSON.stringify(unverified) ||
    (message.file !== undefined && message.file !== input.path) ||
    (message.hash !== undefined && message.hash !== input.sha256) ||
    (verified && (message.error || !input.readable || input.format === 'unknown' ||
      (message.outcome !== undefined && message.outcome !== 'ok')))
  )
    return null;
  return { path: input.path, sha256: input.sha256, size: input.size, format: input.format, verified, checks };
}
