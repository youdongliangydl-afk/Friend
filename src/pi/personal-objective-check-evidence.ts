import { createHash } from 'node:crypto';
import { pdfProjection } from './pdf-projection';
import { storedDeliveryBody } from './personal-delivery-body';
import type { PersonalDeliveryReport } from './personal-delivery';
import type { PersonalVerificationEvidence } from './personal-verification-contract';
import { safeReadTargetPath } from './shared';

/** All fields other than review originate in the manager. No model-selected
 * paths, run lineage, retries, workspace or permissions enter this structure. */
export interface PersonalVerificationTask {
  taskId: string;
  runId: string;
  matterId?: string;
  sessionId?: string;
  objective?: string;
  outputs?: readonly string[];
  inputs?: readonly string[];
  dependsOn?: readonly string[];
  fileRunIds?: readonly string[];
  attempts?: number;
}
export interface PersonalVerificationDocument {
  taskId: string;
  runId: string;
  version: string;
  text: string;
  page?: number;
}
export interface PersonalVerificationContext {
  ownerId?: string;
  goal?: string;
  decided?: true;
  revision?: number | string;
  tasks?: readonly PersonalVerificationTask[];
  documents?: readonly PersonalVerificationDocument[];
  review?: unknown;
  expectedFingerprint?: string;
}

export interface Artifact {
  ref: PersonalVerificationEvidence;
  path?: string;
  pages: Map<number, string>;
}

export const identity = (taskId: string, version: string) => JSON.stringify([taskId, version]);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sorted = (values: unknown[]) => values.map(value => JSON.stringify(value)).sort();
const canonical = (name: string) => name.normalize('NFC').replace(/^\.\//u, '');
const name = (path: string) => path.split(/[\\/]/u).at(-1)!;

// A change to the objective, accepted run, read authority, cited bytes or output
// version invalidates a previous check. A repeated publication attempt does not.
export function scopeFingerprint(report: PersonalDeliveryReport, context: PersonalVerificationContext) {
  const tasks = (context.tasks ?? []).map(t => [
    t.taskId, t.runId, t.matterId, t.sessionId, t.objective, t.outputs, t.inputs, t.dependsOn, t.fileRunIds,
  ]);
  const items = report.items.map(item => [
    item.taskId, item.matterId, item.sessionId, item.runId, item.status ?? 'done',
    sorted(item.files.map(f => [f.sessionId, f.runId, f.path, f.version, f.snapshotAvailable, f.at])),
    item.body?.version, sorted((item.inputSources ?? []).map(s => [s.version, s.path, s.sha256, s.projection, s.previousRead])),
    sorted(item.readSources.map(s => [s.version, s.url, s.citedBy])),
  ]);
  const docs = (context.documents ?? []).map(d => [d.taskId, d.runId, d.version, d.page, digest(d.text)]);
  return digest(JSON.stringify([context.ownerId, report.delegationId, context.goal, context.revision,
    sorted(tasks), sorted(items), sorted(docs), report.unstarted, ...(context.decided ? ['decided'] : [])]));
}

type Collection = {
  artifacts: Map<string, Artifact>;
  missingOutputs: Map<string, string[]>;
  problem?: string;
  missing?: string;
};

/** Rebuild this index for each check. A title, summary, matching basename or
 * display order cannot join evidence across two tasks. */
export function collectEvidence(report: PersonalDeliveryReport, context: PersonalVerificationContext): Collection {
  const artifacts = new Map<string, Artifact>();
  const missingOutputs = new Map<string, string[]>();
  const invalid = (problem: string) => ({ artifacts, missingOutputs, problem });
  const { tasks, ownerId } = context;
  if (!ownerId || !context.goal?.trim() || !report.delegationId || !tasks?.length)
    return invalid('还需核对本次委托的原始目标和交付范围。');
  if (report.unstarted?.length || report.items.length !== tasks.length || report.items.some(i => i.status === 'failed'))
    return invalid('本次仍有未交付或未通过验收的内容。');
  const expected = new Map(tasks.map(t => [t.taskId, t]));
  const sessions = new Set<string>();
  const runs = new Set<string>();
  const matter = report.items[0]?.matterId;
  if (!matter || tasks.length !== expected.size || tasks.some(t => t.dependsOn?.some(id => id === t.taskId || !expected.has(id))))
    return invalid('委托范围或依赖项无法唯一确定。');
  const docs = new Map<string, Map<number, string>>();
  for (const d of context.documents ?? []) {
    const key = identity(d.taskId, d.version);
    const pages = docs.get(key) ?? new Map<number, string>();
    const page = d.page ?? 0;
    if (!d.version || expected.get(d.taskId)?.runId !== d.runId || d.text.includes('\0') ||
        (d.page !== undefined && (!Number.isSafeInteger(page) || page < 1)) ||
        pages.has(page) || (pages.size && (!page || pages.has(0))))
      return invalid('资料快照的版本、页码或所属范围不唯一。');
    pages.set(page, d.text);
    docs.set(key, pages);
  }
  let missing: string | undefined;
  for (const item of report.items) {
    const { taskId, runId, sessionId } = item;
    const task = expected.get(taskId);
    if (!task || !taskId || !runId || !sessionId || item.matterId !== matter || task.runId !== runId ||
        (task.matterId !== undefined && task.matterId !== matter) ||
        (task.sessionId !== undefined && task.sessionId !== sessionId) ||
        sessions.has(sessionId) || runs.has(runId) || item.delivery || item.received || item.receivedInputs ||
        item.failureEvidence || item.cancelledOverwrite || (item.status !== undefined && item.status !== 'done'))
      return invalid('当前要求与成果版本不一致，请先核对本版。');
    expected.delete(taskId);
    sessions.add(sessionId);
    runs.add(runId);
    function add(kind: PersonalVerificationEvidence['kind'], version: string, label: string, path?: string) {
      const key = identity(taskId, version);
      if (!version || artifacts.has(key)) return;
      const artifact: Artifact = { ref: { kind, version, taskId, runId, label }, path, pages: docs.get(key) ?? new Map() };
      artifacts.set(key, artifact);
      return artifact;
    }

    const outputs = new Set<string>();
    for (const f of item.files) {
      if (!safeReadTargetPath(f.path) || f.snapshotAvailable !== true || !f.version || f.sessionId !== sessionId ||
          !f.runId || (f.runId !== runId && !task.fileRunIds?.includes(f.runId)) ||
          outputs.has(canonical(f.path)) || !add('file', f.version, name(f.path), f.path))
        return invalid('成果文件与本次验收版本不符，需重新核对原件。');
      outputs.add(canonical(f.path));
    }
    if (task.outputs?.some(path => !safeReadTargetPath(path))) return invalid('交付路径尚未确认。');
    const absent = task.outputs?.filter(path => !outputs.has(canonical(path)));
    if (absent?.length) missingOutputs.set(taskId, absent.map(name));
    if (item.body) {
      const body = storedDeliveryBody(ownerId, report.delegationId, item);
      const artifact = body && add('body', body.version, '交付正文');
      if (!body || !artifact || artifact.pages.size) return invalid('交付正文已变化，请核对原始版本。');
      artifact.pages.set(0, body.text);
    }
    const inputs = new Set<string>();
    for (const pin of item.inputSources ?? []) {
      if (!safeReadTargetPath(pin.path) || !pin.entries?.length || !/^[0-9a-f]{64}$/u.test(pin.sha256))
        return invalid('来源缺少可核实的读取记录。');
      const artifact = add('input', pin.version, name(pin.path), pin.path);
      if (!artifact) return invalid('来源版本不唯一。');
      const original = artifact.pages.get(0);
      if (original === undefined) continue;
      if (digest(original) !== (pin.projection ?? pin.sha256) ||
          (!pin.projection && Buffer.byteLength(original) !== pin.size) || inputs.has(canonical(pin.path)))
        return invalid('原始材料与已读版本不一致。');
      if (pin.projection && /\.pdf$/iu.test(pin.path))
        pdfProjection(original)?.forEach((page, i) => artifact.pages.set(i + 1, page));
      inputs.add(canonical(pin.path));
    }
    if (task.inputs?.some(path => !safeReadTargetPath(path))) return invalid('材料路径尚未确认。');
    const unavailable = task.inputs?.filter(path => !inputs.has(canonical(path)));
    if (unavailable?.length) missing = '还缺完整的原始材料「' + name(unavailable[0]) + '」。';
    for (const source of item.readSources) {
      if (!source.citedBy.some(v => item.files.some(f => f.version === v)) || !URL.canParse(source.url)) continue;
      const url = new URL(source.url);
      if (!/^https?:$/u.test(url.protocol) || url.username || url.password) continue;
      if (!add('web', source.version, url.hostname)) return invalid('网络来源版本不唯一。');
    }
  }
  for (const key of docs.keys()) if (!artifacts.has(key)) return invalid('存在不属于本次交付的来源或文件版本。');
  return { artifacts, missingOutputs, missing };
}
