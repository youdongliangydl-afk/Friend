import type { Message } from './shared';

type CheckStatus = 'passed' | 'failed' | 'unverified';
type Scalar = string | number;

export const PDF_VERIFICATION_MAX_PAGES = 32;
export const PDF_VERIFICATION_PREVIEW_CHARS = 120;
export const PDF_VERIFICATION_MAX_FOOTERS = 16;
export const PDF_VERIFICATION_MAX_MISSING = 8;

export interface PdfVerificationPage {
  page: number;
  status: 'text' | 'no-text' | 'failed' | 'unverified';
  text?: string;
  textTruncated?: boolean;
}

export interface PdfVerificationEvidence {
  pageCount: number;
  pages: PdfVerificationPage[];
  pagesOmitted: number;
  footerPages: number[];
}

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
  pdf?: PdfVerificationEvidence;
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
const formats = new Set(['docx', 'xlsx', 'pptx', 'pdf', 'json', 'csv', 'text', 'unknown']);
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
  'pdf',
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

function validPdfEvidence(value: unknown, status: CheckStatus): boolean {
  const evidence = record(value);
  if (!evidence || Object.keys(evidence).length !== 4 || !integer(evidence.pageCount) ||
      evidence.pageCount < 1 || !integer(evidence.pagesOmitted) || !Array.isArray(evidence.pages) ||
      evidence.pages.length === 0 || evidence.pages.length > PDF_VERIFICATION_MAX_PAGES ||
      evidence.pages.length + evidence.pagesOmitted !== evidence.pageCount ||
      !Array.isArray(evidence.footerPages) || evidence.footerPages.length > PDF_VERIFICATION_MAX_FOOTERS)
    return false;

  const pagesWithText = new Set<number>();
  for (const [index, raw] of evidence.pages.entries()) {
    const page = record(raw);
    if (!page || page.page !== index + 1) return false;
    if (page.status === 'text') {
      if (Object.keys(page).length !== 4 || typeof page.text !== 'string' || !page.text.trim() ||
          page.text.length > PDF_VERIFICATION_PREVIEW_CHARS || typeof page.textTruncated !== 'boolean' ||
          /[\p{Cc}\p{Cf}]/u.test(page.text)) return false;
      pagesWithText.add(page.page);
    } else if (Object.keys(page).length !== 2 ||
        !['no-text', 'failed', 'unverified'].includes(page.status as string) ||
        (status === 'unverified' && page.status === 'failed')) return false;
  }
  return evidence.footerPages.every((page, index) => integer(page) && pagesWithText.has(page) &&
    (index === 0 || page > (evidence.footerPages as number[])[index - 1])) &&
    (status !== 'passed' || (evidence.pagesOmitted === 0 && pagesWithText.size === evidence.pageCount));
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
  const pdfContent = check.name === 'content' && check.kind === 'pdf';
  if (check.pdf !== undefined && (!pdfContent || !validPdfEvidence(check.pdf, check.status))) return null;
  if (pdfContent && (check.detail === undefined || (check.status === 'passed' && check.pdf === undefined))) return null;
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
    if (input.format === 'pdf' && check.name === 'requiredText' && check.missing &&
        (check.missing.length > PDF_VERIFICATION_MAX_MISSING ||
          check.missing.some((item) => !item.trim() || item.length > PDF_VERIFICATION_PREVIEW_CHARS ||
            /[\p{Cc}\p{Cf}]/u.test(item)))) return null;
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
