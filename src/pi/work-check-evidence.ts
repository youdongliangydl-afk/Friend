import type { ProjectTestResult } from '../contracts';
import type { workCheckInputSnapshot } from '../tools/project-integration';
import { safeReadTargetPath, type Message } from './shared';
import type { WorkCheckMeasurement, WorkCheckQuantity, WorkTestReceipt } from './work-check-contract';
import { nonExecutingTestOption, reportOnlyCommand, reportsSuccessfulTests, testOutputState } from './work-check-test-output';

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const units = new Set(['px', 'ms', 's', '%', 'rem', 'em']);
type Operator = WorkCheckMeasurement['expected']['operator'];

export function workCheckPath(value: unknown): value is string {
  return safeReadTargetPath(value) && value.length <= 1024 && !value.includes('\\') &&
    value.split('/').every(part => part && part !== '.' && part.toLowerCase() !== 'node_modules');
}

function quantity(value: unknown): WorkCheckQuantity | undefined {
  if (!plain(value) || typeof value.value !== 'number' || !Number.isFinite(value.value) ||
      Math.abs(value.value) > 1_000_000_000 || typeof value.unit !== 'string' || !units.has(value.unit)) return;
  return { value: value.value, unit: value.unit as WorkCheckQuantity['unit'] };
}

function measurement(value: unknown): WorkCheckMeasurement | undefined {
  if (!plain(value) || !plain(value.expected)) return;
  const { width, height } = value;
  const expected = quantity(value.expected);
  const actual = quantity(value.actual);
  const operator = value.expected.operator;
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > 8192 ||
      typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > 8192 ||
      !expected || !actual || actual.unit !== expected.unit ||
      typeof operator !== 'string' || !['=', '<', '>', '<=', '>='].includes(operator)) return;
  return { width, height, expected: { ...expected, operator: operator as Operator }, actual };
}

function meetsTarget(result: WorkCheckMeasurement): boolean {
  const { actual, expected } = result;
  return {
    '=': actual.value === expected.value,
    '<': actual.value < expected.value,
    '>': actual.value > expected.value,
    '<=': actual.value <= expected.value,
    '>=': actual.value >= expected.value,
  }[expected.operator];
}

export function workTestReceipt(value: unknown): WorkTestReceipt | undefined {
  if (!plain(value) || value.schema !== 1 || !digest(value.identity) || !digest(value.version) ||
      !digest(value.manifestHash) || (value.status !== 'passed' && value.status !== 'failed') ||
      !Array.isArray(value.inputPaths) || !value.inputPaths.length || value.inputPaths.length > 6000) return;
  const inputPaths: string[] = [];
  const seen = new Set<string>();
  let pathBytes = 0;
  for (const path of value.inputPaths) {
    if (!workCheckPath(path) || seen.has(path)) return;
    pathBytes += Buffer.byteLength(path);
    if (pathBytes > 160_000) return;
    inputPaths.push(path);
    seen.add(path);
  }
  if (!seen.has('package.json')) return;
  let metadata: WorkTestReceipt['metadata'];
  if (value.metadata !== undefined) {
    const proof = value.metadata;
    if (!plain(proof) || !digest(proof.inputs) || !digest(proof.manifest) ||
        (proof.targetHash !== undefined && !digest(proof.targetHash))) return;
    metadata = { inputs: proof.inputs, manifest: proof.manifest, ...(proof.targetHash && { targetHash: proof.targetHash }) };
  }
  let target: WorkTestReceipt['target'];
  if (value.target !== undefined) {
    if (!plain(value.target) || !workCheckPath(value.target.path) || !seen.has(value.target.path)) return;
    const observed = measurement(value.target.measurement);
    if (value.target.measurement !== undefined && (!observed || meetsTarget(observed) !== (value.status === 'passed'))) return;
    target = { path: value.target.path, ...(observed && { measurement: observed }) };
  }
  return {
    schema: 1, identity: value.identity, version: value.version, manifestHash: value.manifestHash,
    status: value.status, inputPaths, ...(metadata && { metadata }), ...(target && { target }),
  };
}

export function trustedWorkTest(run: Message): WorkTestReceipt | undefined {
  if (run.role !== 'tool' || run.tool !== 'run_tests' || !run.entryId || run.entryId !== run.id ||
      !run.callId || run.running || run.priorWorkspace || run.truncated ||
      !Number.isSafeInteger(run.at) || run.at <= 0) return;
  const receipt = workTestReceipt(run.workTestReceipt);
  if (!receipt || receipt.manifestHash !== run.testManifestHash) return;
  if (receipt.status === 'passed' ? run.error !== false || run.outcome !== 'ok' :
    run.error !== true || run.outcome !== 'error') return;
  return receipt;
}

const numbers = /^(<=|>=|<|>|=|≤|≥)?\s*(-?\d{1,9}(?:\.\d{1,5})?)\s*(px|ms|s|%|rem|em)$/u;
function reading(value: unknown) {
  if (typeof value !== 'string') return;
  const match = numbers.exec(value.trim());
  if (!match) return;
  const [, operator, numeric, unit] = match;
  return {
    value: Number(numeric), unit,
    ...(operator && { operator: operator === '≤' ? '<=' : operator === '≥' ? '>=' : operator }),
  };
}

type Snapshot = Awaited<ReturnType<typeof workCheckInputSnapshot>>;

/** Preserve only one recognized, in-scope diagnostic. Never use command output
 * to prove the version, process exit or any additional project capability. */
function checkedDiagnostic(result: ProjectTestResult, before: Snapshot) {
  let target: WorkTestReceipt['target'];
  let reports = 0;
  for (const raw of result.output.split(/\r?\n/, 601)) {
    const line = raw.trim();
    if (line.length > 2048) continue;
    const summary = /^(PASS|FAIL)\s+([^:\s]+):(\d{1,6})(?:\s|$)/u.exec(line);
    if (summary && workCheckPath(summary[2]) && before.fileHash(summary[2])) {
      if ((summary[1] === 'PASS') !== (result.status === 'passed')) return { inconsistent: true };
      reports++;
      target ??= { path: summary[2] };
      if (target.path !== summary[2]) return {};
      continue;
    }
    if (!line.startsWith('{')) continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { continue; }
    if (!plain(value) || !workCheckPath(value.file) || !before.fileHash(value.file) ||
        !Number.isSafeInteger(value.line) || Number(value.line) < 1 || !plain(value.viewport)) continue;
    const expected = reading(value.expected);
    const actual = reading(value.actual ?? value.received);
    if (!expected || !actual || actual.operator) continue;
    const observed = measurement({ ...value.viewport, expected: { ...expected, operator: expected.operator ?? '=' }, actual });
    if (!observed) continue;
    if (meetsTarget(observed) !== (result.status === 'passed')) return { inconsistent: true };
    if (target && target.path !== value.file) return {};
    reports++;
    target = { path: value.file, measurement: observed };
  }
  return reports === 1 ? { target } : {};
}

export async function captureWorkTestReceipt(before: Snapshot | undefined, manifestHash: string,
  script: string, result: ProjectTestResult, signal: AbortSignal): Promise<WorkTestReceipt | undefined> {
  if (!before || before.manifestHash !== manifestHash || result.truncated ||
      result.output.length > 48_000 || result.output.split('\n', 601).length > 600 || result.signal !== null ||
      (result.status !== 'passed' && result.status !== 'failed') ||
      (result.status === 'passed' ? result.exitCode !== 0 : !Number.isSafeInteger(result.exitCode) || Number(result.exitCode) <= 0))
    return;
  const outputState = testOutputState(result.output);
  if (reportOnlyCommand(script) || nonExecutingTestOption.test(script) ||
      outputState === 'empty' || (result.status === 'passed' && outputState === 'failed')) return;
  if (!(await before.verify(signal).catch(() => false))) return;
  const diagnostic = checkedDiagnostic(result, before);
  if (diagnostic.inconsistent || (result.status === 'passed' &&
    !diagnostic.target?.measurement && !reportsSuccessfulTests(result.output))) return;
  const targetHash = diagnostic.target && before.fileHash(diagnostic.target.path);
  return workTestReceipt({
    schema: 1, identity: before.identity, version: before.version, manifestHash, status: result.status,
    inputPaths: before.inputPaths, metadata: { ...before.metadata, ...(targetHash && { targetHash }) },
    ...(diagnostic.target && { target: diagnostic.target }),
  });
}
