import { createHash } from 'node:crypto';
import { basename, extname, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { extractOfficeText } from '../desktop/office-text';
import { projectVersion } from '../tools/project-integration';
import { WorkspaceFiles } from '../tools/files';
import { DELIVERY_DOCUMENT_LIMIT, deliveryDocumentBytesAllowed, isArchivedDeliveryVersion } from './delivery-document';
import { inspectPdfDelivery, previewPdfDelivery, type PdfDeliveryCheck, type PdfDeliveryFacts } from './delivery-pdf';
import { safeReadTargetPath, type Message, type Task } from './shared';
import { parseVerification } from './verification-receipt';

export interface DeliveryScope {
  deliveryId: string;
  version: number;
  requirement: string;
}

export interface DeliveryActor {
  taskId: string;
  sessionId: string;
  runId: string;
}

export interface DeliveryProblem {
  path?: string;
  reason: string;
}

export interface DeliveryVersionFile {
  path: string;
  sha256: string;
  size: number;
  identity: string;
}

export interface DeliveryVersion {
  workspace: string;
  key: string;
  capturedAt: number;
  paths: string[];
  files: DeliveryVersionFile[];
  problems: DeliveryProblem[];
}

type TestReceipt = { id: string; tool: 'run_tests' | 'run_shell' | 'verify_deliverable'; path?: string };

export interface IndependentDeliveryCheck {
  projectVersion?: string;
  scope: DeliveryScope;
  checker: DeliveryActor;
  version: DeliveryVersion;
  receipts: TestReceipt[];
  pdfs: (PdfDeliveryFacts & { path: string; sha256: string })[];
  problems: DeliveryProblem[];
}

const maxPaths = 32;
const maxSnapshotBytes = 64 * 1024 * 1024;

function sha256(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

function versionKey(workspace: string, paths: readonly string[], files: readonly DeliveryVersionFile[]) {
  return sha256(JSON.stringify([workspace, paths, files.map((file) => [file.path, file.sha256, file.size, file.identity])]));
}

function capture(workspace: string, input: readonly string[], retainBytes: boolean) {
  const capturedAt = Date.now();
  const problems: DeliveryProblem[] = [];
  const files: DeliveryVersionFile[] = [];
  const bytes = new Map<string, Buffer>();
  const identities = new Set<string>();
  const paths = [...new Set(input)].sort();
  const ws = new WorkspaceFiles(workspace, { canonicalRoot: true });
  let total = 0;
  if (!isAbsolute(workspace) || ws.root !== workspace || paths.length === 0 || paths.length > maxPaths) {
    problems.push({ reason: '交付需指定有效的项目和待核对的文件路径。' });
  } else {
    for (const path of paths) {
      if (!safeReadTargetPath(path) || /\\/.test(path)) {
        problems.push({ path, reason: '交付路径不在允许的项目文件范围。' });
        continue;
      }
      try {
        const snapshot = ws.readVersionedSnapshot(path, Math.min(DELIVERY_DOCUMENT_LIMIT, maxSnapshotBytes - total));
        if (identities.has(snapshot.identity)) {
          problems.push({ path, reason: '同一个文件被多个交付路径引用。' });
          continue;
        }
        total += snapshot.bytes.length;
        identities.add(snapshot.identity);
        files.push({
          path: snapshot.path,
          sha256: snapshot.hash,
          size: snapshot.bytes.length,
          identity: snapshot.identity,
        });
        if (retainBytes) bytes.set(snapshot.path, snapshot.bytes);
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        problems.push({ path, reason: missing ? '实际交付文件不存在。' : '实际交付文件已变化、不可读取或路径不安全。' });
      }
    }
  }
  return { version: { workspace, paths, key: versionKey(workspace, paths, files), capturedAt, files, problems }, bytes };
}

/** Read the actual regular file inside the exact project. A replacement creates a new version even if its bytes match. */
export function captureDeliveryVersion(workspace: string, paths: readonly string[]): DeliveryVersion {
  return capture(workspace, paths, false).version;
}

export function compareDeliveryVersions(expected: DeliveryVersion, current: DeliveryVersion): boolean {
  return !expected.problems.length && !current.problems.length &&
    Number.isSafeInteger(expected.capturedAt) && expected.capturedAt > 0 &&
    Number.isSafeInteger(current.capturedAt) && current.capturedAt > 0 &&
    expected.files.length > 0 && expected.files.length === expected.paths.length &&
    expected.key === versionKey(expected.workspace, expected.paths, expected.files) &&
    current.key === versionKey(current.workspace, current.paths, current.files) &&
    expected.key === current.key;
}

function difference(expected: DeliveryVersion, current: DeliveryVersion): DeliveryProblem[] {
  if (compareDeliveryVersions(expected, current)) return [];
  if (current.problems.length) return current.problems;
  if (expected.problems.length) return expected.problems;
  return [{ reason: '实际交付与开始检查时的文件版本不同，请重新检查。' }];
}

/**
 * For ordinary tasks, verify real write receipts and exact requested outputs.
 * Old unbound delivery indexes remain available for transcript review.
 */
export function reviewDeliveryVersion(
  workspace: string,
  files: Task['files'],
  messages: readonly Message[],
  requiredPaths: readonly string[] = [],
) {
  const key = (path: string) => (path.startsWith('./') ? path.slice(2) : path).normalize('NFC');
  const required = new Set(requiredPaths.map(key));
  const applied = new Map(messages.map((message) => [message.id, message]));
  const selected = files.flatMap((file) => {
    const receipt = file.version ? applied.get(file.version) : undefined;
    const relevant =
      required.has(key(file.path)) ||
      ((receipt?.tool === 'write' || receipt?.tool === 'edit') && !!(receipt.hash || receipt.afterHash));
    return relevant ? [{ file, receipt }] : [];
  });
  if (!selected.length) return;
  const version = captureDeliveryVersion(workspace, selected.map(({ file }) => file.path));
  for (const { file, receipt } of selected) {
    const snapshot = version.files.find((candidate) => key(candidate.path) === key(file.path));
    if (!snapshot) continue;
    if (!file.snapshotAvailable || !receipt || typeof receipt.after !== 'string' ||
      sha256(receipt.after) !== snapshot.sha256 ||
      (receipt.afterHash !== undefined && receipt.afterHash !== snapshot.sha256) ||
      (receipt.hash !== undefined && receipt.hash !== snapshot.sha256))
      version.problems.push({ path: file.path, reason: '实际交付文件与已应用的写入回执不同。' });
  }
  return version;
}

function isCurrentToolMessage(message: Message) {
  return message.role === 'tool' && !message.running && !message.priorWorkspace &&
    typeof message.callId === 'string' && !!message.callId;
}

function isSuccess(message: Message) {
  return !message.error && !message.emptyFailure &&
    (message.outcome === undefined || ['ok', 'passed', 'completed'].includes(message.outcome));
}

// Shell execution alone can run arbitrary work. Only an explicitly selected test command
// or a recognizable test runner is considered, and its real tool exit must be successful.
function isTestCommand(command: string, selected: readonly string[]) {
  if (/(?:^|\s)(?:-h|--help|--version|--listTests|--collect-only|--test-name-pattern|--dry-run)(?:\s|=|$)/i.test(command)) return false;
  if (selected.includes(command)) return true;
  if (/[\r\n;&|><`$]/.test(command)) return false;
  return /^\s*(?:npm\s+(?:run\s+)?test(?:\s|$)|pnpm\s+(?:run\s+)?test(?:\s|$)|node\s+--test(?:\s|$)|pytest(?:\s|$)|python3?\s+-m\s+(?:pytest|unittest)(?:\s|$))/u.test(command);
}

function checkReceipts(
  messages: readonly Message[],
  version: DeliveryVersion,
  shellCommands: readonly string[],
  after: number,
) {
  const attempts = new Map<string, { receipt?: TestReceipt; problem?: DeliveryProblem }>();
  for (const m of messages) {
    const observedAt = m.startedAt ?? m.at;
    if (!isCurrentToolMessage(m) || !Number.isFinite(observedAt) || observedAt < after) continue;
    if (m.applied && version.files.some((file) => file.path.normalize('NFC') === m.file?.normalize('NFC'))) {
      attempts.set('modified:' + m.id, {
        problem: { path: m.file, reason: '独立检查会话修改了待核验的文件，需要由另一次检查验收。' },
      });
    }
    if (m.tool === 'run_tests') {
      try {
        const result = JSON.parse(m.text);
        if (result?.status === 'failed' && (result.exitCode !== 0 || result.signal)) {
          attempts.set(m.tool,{problem:{reason:'项目测试失败，需修正后对本版重新运行测试。'}});
          continue;
        }
      } catch { /* The full receipt check below rejects malformed results. */ }
    }
    if (m.tool === 'run_tests' || (m.tool === 'run_shell' && m.command && isTestCommand(m.command, shellCommands))) {
      if (/\b(?:no tests? (?:found|ran|collected)|(?:tests?|passed)\s*[:=]?\s*0\b|0 tests? (?:passed|run|collected))|未发现测试|未运行测试/i.test(m.text) ||
          (m.projectChange && (m.projectChange.status !== 'unchanged' || !m.projectChange.integratedVersion ||
          (m.tool === 'run_tests' && m.projectTestVersion !== m.projectChange.integratedVersion)))) {
        attempts.set('invalid:' + m.id,{problem:{reason:'测试未运行或未绑定当前集成版本。'}});
        continue;
      }
    }
    if (m.tool === 'run_tests') {
      let passed = false;
      try {
        const result = JSON.parse(m.text);
        passed = isSuccess(m) && result.status === 'passed' && result.exitCode === 0 && result.signal === null;
      } catch {
        // Invalid receipts never establish a pass.
      }
      attempts.set(m.tool, passed
        ? { receipt: { id: m.id, tool: m.tool } }
        : { problem: { reason: '项目测试失败或结果待核实。' } });
    } else if (m.tool === 'run_shell' && m.command && isTestCommand(m.command, shellCommands)) {
      const passed = isSuccess(m) && m.exitCode === 0 && !m.termination &&
        (!m.cwd || m.cwd === '.' || safeReadTargetPath(m.cwd));
      attempts.set(JSON.stringify([m.tool, m.command]), passed
        ? { receipt: { id: m.id, tool: m.tool } }
        : { problem: { reason: '独立测试命令失败或结果待核实。' } });
    } else if (m.tool === 'verify_deliverable') {
      const report = parseVerification(m);
      const path = report?.path ?? m.file ?? m.targetPath;
      const file = version.files.find((item) => item.path === path);
      if (!file) continue;
      attempts.set(JSON.stringify([m.tool, file.path]), report?.verified && report.sha256 === file.sha256 && isSuccess(m)
        ? { receipt: { id: m.id, tool: m.tool, path: file.path } }
        : { problem: { path: file.path, reason: '文件核验失败或核验回执指向其他版本。' } });
    }
  }
  const receipts = [...attempts.values()].flatMap((attempt) => attempt.receipt ? [attempt.receipt] : []);
  const problems = [...attempts.values()].flatMap((attempt) => attempt.problem ? [attempt.problem] : []);
  const coversEveryFile = version.files.every((file) => receipts.some((receipt) => receipt.path === file.path));
  if (!receipts.length || (!receipts.some((receipt) => receipt.tool !== 'verify_deliverable') && !coversEveryFile))
    problems.push({ reason: '当前版本缺少覆盖交付文件的独立测试或文件核验回执。' });
  return { receipts, problems };
}

export async function recordDeliveryCheck({
  scope, checker, before, messages, shellCommands = [], pdf = {}, requireProjectVersion = false,
}: {
  scope: DeliveryScope;
  checker: DeliveryActor;
  before: DeliveryVersion;
  messages: readonly Message[];
  /** Exact commands selected by the trusted caller before the check run. */
  shellCommands?: readonly string[];
  requireProjectVersion?: boolean;
  pdf?: Readonly<Record<string, PdfDeliveryCheck>>;
}): Promise<IndependentDeliveryCheck> {
  const { version, bytes } = capture(before.workspace, before.paths, true);
  const problems = difference(before, version);
  const pdfs: IndependentDeliveryCheck['pdfs'] = [];
  const result: IndependentDeliveryCheck = {
    scope: { ...scope }, checker: { ...checker }, version, receipts: [] as TestReceipt[], pdfs, problems,
  };
  if (problems.length) return result;
  const receipts = checkReceipts(messages, version, shellCommands, before.capturedAt);
  result.receipts = receipts.receipts;
  problems.push(...receipts.problems);
  for (const file of version.files) {
    const content = bytes.get(file.path)!;
    const extension = extname(file.path).toLowerCase();
    try {
      if (extension === '.pdf') {
        const facts = await inspectPdfDelivery(content, pdf[file.path], result.scope.requirement);
        pdfs.push({ ...facts, path: file.path, sha256: file.sha256 });
        problems.push(...facts.failures.map((reason) => ({ path: file.path, reason })));
      } else if (extension === '.xlsx') {
        extractOfficeText(extension, content);
      }
    } catch {
      problems.push({ path: file.path, reason: '无法打开或检查实际交付文件。' });
    }
  }
  const ids = new Set(result.receipts.map((receipt) => receipt.id));
  const tests = messages.filter((m) => ids.has(m.id) && ['run_tests','run_shell'].includes(m.tool ?? ''));
  if (tests.length && (requireProjectVersion || tests.some((m) => m.projectTestVersion || m.projectChange))) {
    // The delivered bytes may still be identical after the source or regression tests change.
    const live = await projectVersion(version.workspace).catch(() => undefined);
    if (!live || tests.some((m) => m.projectChange?.status !== 'unchanged' ||
        m.projectChange.integratedVersion !== live || (m.tool === 'run_tests' && m.projectTestVersion !== live)))
      problems.push({ reason: '项目或测试代码与复验版本不同，需在最新版本重测。' });
    else result.projectVersion = live;
  }
  problems.push(...difference(version, captureDeliveryVersion(version.workspace, version.paths)));
  return result;
}

export function assessJointDelivery({
  scope, producer, expected, check, expectedChecker,
}: {
  scope: DeliveryScope;
  producer: DeliveryActor;
  expected: DeliveryVersion;
  check?: IndependentDeliveryCheck;
  expectedChecker?: DeliveryActor;
}) {
  const current = captureDeliveryVersion(expected.workspace, expected.paths);
  const problems = difference(expected, current);
  if (!check || check.scope.deliveryId !== scope.deliveryId || check.scope.version !== scope.version ||
    check.scope.requirement !== scope.requirement) {
    problems.push({ reason: '当前要求版本缺少独立检查。' });
  } else {
    if (!check.checker.taskId || !check.checker.sessionId || !check.checker.runId ||
      check.checker.sessionId === producer.sessionId || check.checker.taskId === producer.taskId ||
      check.checker.runId === producer.runId)
      problems.push({ reason: '交付需要不同会话、不同执行轮提供独立检查。' });
    if (expectedChecker && (
      expectedChecker.taskId !== check.checker.taskId || expectedChecker.sessionId !== check.checker.sessionId ||
      expectedChecker.runId !== check.checker.runId
    )) problems.push({ reason: '独立检查不是当前测试执行轮。' });
    if (!compareDeliveryVersions(expected, check.version))
      problems.push({ reason: '独立检查对应的文件版本已过期。' });
    if (!check.receipts.length && !check.problems.length)
      problems.push({ reason: '独立检查缺少工具回执。' });
    problems.push(...check.problems);
  }
  return { ok: problems.length === 0, current, problems };
}

export interface ArchivedDeliveryFile {
  path: string;
  sessionId: string;
  version: string;
  runId: string;
  at: number;
  sha256: string;
  size: number;
  snapshotAvailable: true;
}

function ensureArchive(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS verified_delivery_files (
    session_id TEXT NOT NULL,
    version TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    at INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (session_id, version)
  ) STRICT`);
}

/** Call inside the transaction that commits the accepted result. Immutable bytes survive workspace changes. */
export function archiveDeliveryVersion(
  db: DatabaseSync,
  scope: DeliveryScope,
  producer: DeliveryActor,
  expected: DeliveryVersion,
  deliverables?: readonly string[],
): ArchivedDeliveryFile[] {
  const captured = capture(expected.workspace, expected.paths, true);
  if (!compareDeliveryVersions(expected, captured.version)) throw Error('实际交付已有变化，请重新检查。');
  const selected = deliverables ? new Set(deliverables) : undefined;
  const files = expected.files.filter((file) => !selected || selected.has(file.path));
  if (!files.length || (selected && files.length !== selected.size)) throw Error('有归档路径不属于已核对的交付版本。');
  if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(producer.sessionId)) throw Error('交付关联会话已变化。');
  ensureArchive(db);
  const insert = db.prepare('INSERT OR IGNORE INTO verified_delivery_files VALUES (?, ?, ?, ?, ?, ?)');
  const find = db.prepare('SELECT at FROM verified_delivery_files WHERE session_id = ? AND version = ?');
  const now = Date.now();
  return files.map((file) => {
    const version = 'delivery-' + sha256(JSON.stringify([scope, producer, expected.key, file.path]));
    insert.run(producer.sessionId, version, file.path, file.sha256, now, captured.bytes.get(file.path)!);
    return { path: file.path, sessionId: producer.sessionId, runId: producer.runId, version,
      at: Number(find.get(producer.sessionId, version)?.at), sha256: file.sha256, size: file.size, snapshotAvailable: true };
  });
}

export function readArchivedDelivery(db: DatabaseSync, sessionId: string, version: string) {
  if (!isArchivedDeliveryVersion(version) ||
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'verified_delivery_files'").get()) return;
  const row = db.prepare(
    'SELECT path, sha256, bytes FROM verified_delivery_files JOIN sessions ON sessions.id = session_id WHERE session_id = ? AND version = ?',
  ).get(sessionId, version);
  if (typeof row?.path !== 'string' || typeof row.sha256 !== 'string' || !(row.bytes instanceof Uint8Array)) return;
  const bytes = Buffer.from(row.bytes);
  if (sha256(bytes) !== row.sha256) throw Error('归档交付版本校验失败。');
  return { path: row.path, sha256: row.sha256, bytes };
}

/** Explicit request for one immutable, previously authorized delivery. Keep binary
 * content out of the transcript. A preview is data, never an execution request. */
export async function previewArchivedDelivery(
  archive: NonNullable<ReturnType<typeof readArchivedDelivery>>,
  pdfPage?: unknown,
) {
  const { path, bytes } = archive;
  if (bytes.length>DELIVERY_DOCUMENT_LIMIT || sha256(bytes)!==archive.sha256)
    throw Error('归档交付版本校验失败。');
  const extension = extname(path).toLowerCase();
  if (extension === '.pdf') return previewPdfDelivery(bytes,pdfPage);
  if (pdfPage !== undefined) throw Error('仅归档 PDF 支持按页查看。');
  const kind = extension === '.xlsx' ? 'xlsx' as const : 'text' as const;
  if (kind==='text' && !['.txt','.text','.md','.markdown','.csv','.json'].includes(extension)) return;
  const text = kind==='xlsx' ? extractOfficeText('.xlsx',bytes).text :
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (text.includes('\\0')) throw Error('归档文件无法作为文本预览。');
  return { kind, text:text.slice(0,12000), textTruncated:text.length>12000 };
}

export function openableArchivedDelivery(archive: NonNullable<ReturnType<typeof readArchivedDelivery>>) {
  if (extname(archive.path).toLowerCase() === '.xlsx') {
    extractOfficeText('.xlsx', archive.bytes);
  } else if (!deliveryDocumentBytesAllowed(archive.path, archive.bytes)) {
    throw Error('此交付文件不支持使用默认应用打开。');
  }
  return basename(archive.path);
}
