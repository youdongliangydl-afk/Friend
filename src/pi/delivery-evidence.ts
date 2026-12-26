import { createHash } from 'node:crypto';
import { basename, extname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { extractOfficeText } from '../desktop/office-text';
import { projectVersion } from '../tools/project-integration';
import { sameVersionedWorkspace, WorkspaceFiles } from '../tools/files';
import { shellSegments } from '../tools/shell';
import { inquiryOnly } from './delivery-change';
import { DELIVERY_DOCUMENT_LIMIT, deliveryDocumentBytesAllowed, isArchivedDeliveryVersion } from './delivery-document';
import { inspectPdfDelivery, previewPdfDelivery, type PdfDeliveryCheck, type PdfDeliveryFacts } from './delivery-pdf';
import { safeReadTargetPath, type Message, type Task } from './shared';
import { parseVerification } from './verification-receipt';
import { documentProblem, type JsonShape } from './document-format';

export interface DeliveryScope {
  deliveryId: string;
  version: number;
  requirement: string;
  requiresProjectTests?: boolean;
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
  /** Absent in checks persisted before the current test and PDF verification rules. */
  evidenceVersion?: number;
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
const standardEvidenceVersion = 1;
const pdfEvidenceVersion = 2;
const missingProjectTest = '本版要求运行项目测试，缺少当前项目版本的独立测试回执。';
const changedProjectTest = '项目或测试代码与复验版本不同，需在最新版本重测。';
const failedProjectTest = '项目测试失败，需修正后对本版重新运行测试。';

const chineseTests = String.raw`(?:(?:(?:[Nn]ode|[Pp]ython|[Gg]o|[Jj]ava)\s*)?(?:(?:回归|单元|集成|自动化|端到端)?测试(?:用例|套件)?|(?:自动化)?回归(?:用例|测试)?|单测)|node\s+--test|npm\s+test|pytest)`;
const testName = String.raw`(?:(?:当前|现有|已有|原有|项目(?:自带|内置)?|全部|所有|完整|相关)(?:的)?\s*)*${chineseTests}`;
const testVerb = String.raw`(?:跑|运行|执行|重跑)\s*(?:(?:完|一(?:下|遍|次|轮|个))\s*)?`;
const chineseTestAction = String.raw`(?:${testVerb}${testName}|把\s*${testName}\s*(?:都\s*)?${testVerb})`;
const chineseTestLead = String.raw`(?:^|并且?|同时|然后|接着|顺便|(?<!不)再|(?:修完|改完|做完|完成)(?:了)?(?:以后|之后|后)?|(?:修改|修复|生成|导出)(?:以后|之后|后))\s*(?:(?:这(?:一)?[版次轮]|本[版次轮]|当前版本|请|麻烦|记得|务必|帮我|帮忙|先|再|也|还要)\s*)*`;
const chineseTestEnd = String.raw`(?=\s*(?:$|确保|确认|验证|通过后|完成后|后再))`;
const chineseSkipTests = new RegExp(String.raw`${chineseTestLead}(?:(?:不再|不用|无需|不必|不需要|不要|不|别)\s*${chineseTestAction}|(?:跳过|省略|取消)\s*${testName})${chineseTestEnd}`, 'u');
const chineseRunTests = new RegExp(`${chineseTestLead}${chineseTestAction}${chineseTestEnd}`, 'u');
const englishTestName = String.raw`(?:(?:the|all|existing|current|project|unit|regression|integration|automated)\s+)*(?:tests?|test\s+suite)`;
const englishTestEnd = String.raw`(?=\s*(?:$|to\b|before\b|after\b))`;
const englishTestLead = String.raw`(?:^|\b(?:and|then|also)\s+)(?:please\s+)?`;
const englishSkipTests = new RegExp(String.raw`${englishTestLead}(?:(?:do not|don't|no need to)\s+run|skip|omit)\s+${englishTestName}${englishTestEnd}`, 'iu');
const englishRunTests = new RegExp(String.raw`${englishTestLead}(?:run|execute|rerun)\s+${englishTestName}${englishTestEnd}`, 'iu');

/** Select a test obligation only from an explicit instruction in the user's current request. */
export function projectTestRequirement(input: string): boolean | undefined {
  const text = input.normalize('NFKC').replace(/```[\s\S]*?```|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, ' ');
  let requirement: boolean | undefined;
  for (const part of text.match(/[^,、;。.!?！\n]+[?!]?/gu) ?? []) {
    const clause = part.trim();
    if (inquiryOnly(clause)) continue;
    if (chineseSkipTests.test(clause) || englishSkipTests.test(clause)) requirement = false;
    else if (chineseRunTests.test(clause) || englishRunTests.test(clause) ||
      /^(?:请|麻烦|同时|并且?|还要)?(?:按(?:项目)?说明)?完成(?:[^不别勿跳过取消省略?？]{1,48}(?:和|及|与))?(?:自动化回归|回归测试|自动化测试)$/u.test(clause)) requirement = true;
  }
  return requirement;
}

function requiresProjectTests(scope: DeliveryScope) {
  return scope.requiresProjectTests ?? (projectTestRequirement(scope.requirement) === true);
}

// Only PDF-bearing deliveries need a fresh check of font and drawing operators.
function evidenceVersionFor(version: DeliveryVersion) {
  return version.files.some(({ path }) => extname(path).toLowerCase() === '.pdf')
    ? pdfEvidenceVersion : standardEvidenceVersion;
}

export function outdatedDeliveryCheck(
  scope: DeliveryScope, version: DeliveryVersion, check: IndependentDeliveryCheck | undefined,
) {
  if (!check) return false;
  const rule = evidenceVersionFor(version);
  return check.evidenceVersion !== rule &&
    (rule === pdfEvidenceVersion || requiresProjectTests(scope));
}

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

/** Only an explicit recheck on an unstarted handoff may accept a new file
 * identity. All original paths, sizes, bytes and project identities must match,
 * and files outside the requested handoff must keep their old identity. */
export function restoredHandoffMatches(
  reviewed: DeliveryVersion, live: DeliveryVersion, inputs: ReadonlySet<string>,
) {
  return compareDeliveryVersions(reviewed, reviewed) && compareDeliveryVersions(live, live) &&
    reviewed.workspace === live.workspace && reviewed.files.length === live.files.length &&
    reviewed.files.every((file, index) => {
      const actual = live.files[index];
      return file.path === actual.path && file.size === actual.size && file.sha256 === actual.sha256 &&
        (file.identity === actual.identity || (inputs.has(outputPathKey(file.path)) &&
          sameVersionedWorkspace(file.identity, actual.identity)));
    });
}

const outputPathKey = (path: string) => path.replace(/^\.\//u, '').normalize('NFC');

/** Check the recorded file identity and bytes again at publication, using only reviewed paths. */
export function ordinaryPublicationProblem(workspace: string, files: Task['files'], accepted?: DeliveryVersion) {
  if (!files.length) return;
  const reviewedPaths = new Set(accepted?.files.map((file) => outputPathKey(file.path)));
  if (!accepted || accepted.workspace !== workspace || reviewedPaths.size !== files.length ||
      files.some((file) => !reviewedPaths.has(outputPathKey(file.path))))
    return '缺少能与当前交付文件对应的验收版本记录，当前版本待核对。已有快照仍可查看。';
  const current = captureDeliveryVersion(workspace, accepted.paths);
  if (compareDeliveryVersions(accepted, current)) return;
  return current.problems.length
    ? '汇报前未能复读全部验收文件，当前版本待核对。此前的核验快照已保留。'
    : '文件在核验后、汇报前已变化，当前版本待核对。此前的核验快照已保留。';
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
  db?: DatabaseSync,
  shape?:JsonShape,
) {
  const key = outputPathKey;
  const required = new Set(requiredPaths.map(key));
  const applied = new Map(messages.map((message) => [message.id, message]));
  const selected = files.flatMap((file) => {
    const receipt = file.version ? applied.get(file.version) : undefined;
    const relevant =
      required.has(key(file.path)) || isArchivedDeliveryVersion(file.version) ||
      ((receipt?.tool === 'write' || receipt?.tool === 'edit') &&
        ((!receipt.truncated && typeof receipt.after === 'string') || !!(receipt.hash || receipt.afterHash)));
    return relevant ? [{ file, receipt }] : [];
  });
  if (!selected.length) return;
  const version = captureDeliveryVersion(workspace, selected.map(({ file }) => file.path));
  for (const { file, receipt } of selected) {
    const snapshot = version.files.find((candidate) => key(candidate.path) === key(file.path));
    if (!snapshot) continue;
    if (isArchivedDeliveryVersion(file.version)) {
      const saved=db && readArchivedDelivery(db,file.sessionId,file.version);
      if (!file.snapshotAvailable || !saved || saved.path!==file.path || saved.sha256!==snapshot.sha256) {
        version.problems.push({path:file.path,reason:'实际文件与本次终端写入的项目快照不同。'});
        continue;
      }
      const problem=documentProblem(file.path,saved.bytes,shape);
      if (problem) version.problems.push({path:file.path,reason:problem});
      const write=messages.findLastIndex(m=>m.id===file.projectWrite && isCurrentToolMessage(m) &&
        isSuccess(m) && m.tool==='run_shell' && m.exitCode===0 && m.projectChange?.status==='integrated' &&
        m.projectChange.changes.some(c=>c.path===file.path && c.after===saved.sha256));
      const ext=extname(file.path).slice(1).toLowerCase();
      const binary=ext==='pdf' || ext==='xlsx';
      if (write<0) {
        version.problems.push({path:file.path,reason:'本版缺少原始项目集成回执。'});
        continue;
      }
      const published=messages[write].projectChange?.changes.find(c=>c.path===file.path)?.afterIdentity;
      if (published!==undefined && published!==sha256(snapshot.identity)) {
        version.problems.push({path:file.path,reason:'实际文件在终端写入后已被替换或再次修改。请核对当前版本，勿重放命令。'});
        continue;
      }
      const last=messages.slice(write+1).findLast(m=>isCurrentToolMessage(m) && m.tool==='verify_deliverable' &&
        key(m.file??m.targetPath??parseVerification(m)?.path??'')===key(file.path));
      const check=last && parseVerification(last);
      if ((binary || last) && (!check?.verified || check.sha256!==saved.sha256 ||
          key(check.path)!==key(file.path) || (binary && check.format!==ext)))
        version.problems.push({path:file.path,reason:'本次输出尚无有效的内容核验。请对同一版文件运行 verify_deliverable，核对失败原因，不要重新生成正确文件。'});
      continue;
    }
    if (!file.snapshotAvailable || !receipt || typeof receipt.after !== 'string' ||
      sha256(receipt.after) !== snapshot.sha256 ||
      (receipt.afterIdentity !== undefined && receipt.afterIdentity !== sha256(snapshot.identity)) ||
      (receipt.afterHash !== undefined && receipt.afterHash !== snapshot.sha256) ||
      (receipt.hash !== undefined && receipt.hash !== snapshot.sha256))
      version.problems.push({ path: file.path, reason: '实际交付文件与已应用的写入回执不同。' });
    else {
      const problem=documentProblem(file.path,Buffer.from(receipt.after),shape);
      if (problem) version.problems.push({path:file.path,reason:problem});
    }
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

/** Capture only documents actually published by this run. Reading an
 * existing file, an exit code, a proposed patch or an earlier hash alone
 * cannot establish delivery. Never index incidental build files. */
export function integratedDocuments(messages:readonly Message[], requiredPaths:readonly string[] = []) {
  const key=(path:string)=>path.normalize('NFC').replace(/^\.\//u,'');
  const required=new Set(requiredPaths.map(key));
  const changed=new Map<string,{path:string;sha256:string;projectWrite:string;identityHash?:string}>();
  const verified=new Map<string,string>();
  for (const m of messages) {
    if (!isCurrentToolMessage(m) || !isSuccess(m)) continue;
    if (m.applied && m.file) changed.delete(key(m.file));
    if (m.tool==='verify_deliverable') {
      const check=parseVerification(m);
      if (check?.verified && check.sha256 && changed.get(key(check.path))?.sha256===check.sha256)
        verified.set(key(check.path),check.sha256);
    }
    const delta=m.projectChange;
    if (m.tool!=='run_shell' || m.exitCode!==0 || delta?.status!=='integrated' ||
        !/^[a-f0-9]{64}$/u.test(delta.integratedVersion??'') || delta.beforeVersion===delta.integratedVersion ||
        delta.totalChanges!==delta.changes.length) continue;
    for (const {path,before,after,afterIdentity} of delta.changes) {
      if (!safeReadTargetPath(path) || path.includes('\\') ||
          path.split('/').some(p=>p.startsWith('.') || p==='node_modules') ||
          !/\.(?:txt|text|md|markdown|csv|tsv|json|jsonl|xlsx|pdf)$/iu.test(path)) continue;
      if (!after || !/^[a-f0-9]{64}$/u.test(after)) {changed.delete(key(path));continue;}
      if (before!==after) changed.set(key(path),{path,sha256:after,projectWrite:m.id,
        ...(afterIdentity!==undefined && {identityHash:afterIdentity})});
    }
  }
  return [...changed.values()].filter(({path,sha256})=>required.size ? required.has(key(path)) : verified.get(key(path))===sha256);
}

function integratedScope(taskId: string): DeliveryScope {
  return { deliveryId:taskId, version:1, requirement:'本轮项目写入' };
}

function archiveId(scope: DeliveryScope, producer: DeliveryActor, key: string, path: string) {
  return 'delivery-' + sha256(JSON.stringify([scope, producer, key, path]));
}

/** Recompute the original archive ID from the entire integration, not from a preview or one file's name. */
export function integratedArchiveVersion(
  producer: DeliveryActor, workspace: string, files: readonly DeliveryVersionFile[], path: string,
) {
  const sorted = [...files].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const key = versionKey(workspace, sorted.map(file => file.path), sorted);
  return archiveId(integratedScope(producer.taskId), producer, key, path);
}

/** Called within the catalog transaction. The archive rechecks identity
 * and bytes before saving. No shell command is rerun to obtain a snapshot. */
export function archiveIntegratedDocuments(
  db:DatabaseSync, workspace:string, actor:DeliveryActor,
  documents:ReturnType<typeof integratedDocuments>,
) {
  const version=captureDeliveryVersion(workspace,documents.map(d=>d.path));
  if (!documents.length || version.problems.length || documents.length!==version.files.length ||
      !documents.every(d=>version.files.some(f=>f.path===d.path && f.sha256===d.sha256 &&
        (d.identityHash===undefined || sha256(f.identity)===d.identityHash))))
    throw Error('项目中的实际文件与终端集成回执不符。');
  return archiveDeliveryVersion(db,integratedScope(actor.taskId),actor,version)
    .map(file=>({...file,projectWrite:documents.find(d=>d.path===file.path)!.projectWrite}));
}

// Shell execution alone can run arbitrary work. Only an explicitly selected test command
// or a recognizable test runner is considered, and its real tool exit must be successful.
const nonExecutingTestOption = /(?:^|\s)['"]?(?:-h|--help|--version|--list(?:Tests|-tests)?|--collect-?only|--co|--test-name-pattern|--dry-run|--if-present)(?=['"]?(?:\s|=|$))/iu;
const packageTestCommand = /^(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?:\s|$)/u;

function isTestCommand(command: string, selected: readonly string[]) {
  if (nonExecutingTestOption.test(command)) return false;
  if (selected.includes(command)) return true;
  if (/[\r\n;&|><`$]/.test(command)) return false;
  const normalized = command.trim();
  return packageTestCommand.test(normalized) ||
    /^(?:node\s+--test|pytest|python3?\s+-m\s+(?:pytest|unittest))(?:\s|$)/u.test(normalized);
}

function toolReport(message: Message): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(message.text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* The caller treats a missing report as unverified. */ }
}

function testOutputState(output: string): 'failed' | 'empty' | undefined {
  const text = stripVTControlCharacters(output);
  // Read the runner's summary rather than matching words in a test name or console log.
  const node = [...text.matchAll(/^([#ℹ])[ \t]+tests[ \t]+(\d+)[ \t]*\r?\n(?:\1[ \t]+suites[ \t]+\d+[ \t]*\r?\n)?\1[ \t]+pass[ \t]+(\d+)(?:[ \t]*\r?\n\1[ \t]+fail[ \t]+(\d+))?/gmu)];
  const jest = /^(?:Test Suites|Tests):[^\r\n]*\b[1-9]\d*[ \t]+failed(?=[ \t]*(?:,|$))/mu;
  const pytest = /^[ \t=]*(?:\d+ \w+, )*[1-9]\d* failed(?:, [^\r\n]+)? in \d+(?:\.\d+)?s[ \t=]*$/mu;
  const unittest = /^FAILED \((?:failures|errors)=[1-9]\d*\b/mu;
  if (node.some((summary) => Number(summary[4]) > 0) || jest.test(text) || pytest.test(text) || unittest.test(text))
    return 'failed';
  if (node.length) return node.every((summary) => summary[2] === '0' || summary[3] === '0') ? 'empty' : undefined;
  if (/^[ \t]*(?:no tests? (?:(?:were )?(?:found|run|collected|executed)|ran)|(?:ran|running|collected|executed)[ \t]+0[ \t]+(?:tests?|items?)|0 tests? (?:passed|run|collected))\b|^[ \t]*[#ℹ]?[ \t]*(?:tests?|passes|pass|passed)[ \t]*[:=]?[ \t]*0[ \t]*$|^[ \t]*未(?:发现|运行|执行)测试/imu.test(text))
    return 'empty';
}

function reportOnlyCommand(command: string) {
  return shellSegments(command).every((part) => /^(?:[:#]|true(?:\s|$)|exit\s+0(?:\s|$)|(?:echo|printf)(?:\s|$))/u.test(part));
}

function packageScriptRanTests(workspace: string, message: Message, report?: Record<string, unknown>) {
  try {
    const { content, hash } = new WorkspaceFiles(workspace, { canonicalRoot: true })
      .readText(join(message.tool === 'run_tests' ? '.' : message.cwd ?? '.', 'package.json'));
    const script = JSON.parse(content.replace(/^\uFEFF/, ''))?.scripts?.test;
    return typeof script === 'string' && !!script.trim() && !reportOnlyCommand(script) &&
      !nonExecutingTestOption.test(script) && (report?.manifestHash === undefined || report.manifestHash === hash);
  } catch {
    return false;
  }
}

function projectTestMatches(message: Message, version: string) {
  const change = message.projectChange;
  return change?.status === 'unchanged' && change.beforeVersion === version && change.integratedVersion === version &&
    change.totalChanges === 0 && Array.isArray(change.changes) && change.changes.length === 0 &&
    (message.tool !== 'run_tests' || message.projectTestVersion === version);
}

function isTestReceipt(receipt: TestReceipt) {
  return receipt.tool === 'run_tests' || receipt.tool === 'run_shell';
}

function checkReceipts(
  messages: readonly Message[],
  version: DeliveryVersion,
  shellCommands: readonly string[],
  after: number,
  requireTests: boolean,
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
    if (m.tool === 'run_tests' || (m.tool === 'run_shell' && m.command && isTestCommand(m.command, shellCommands))) {
      const key = m.tool === 'run_tests' ? m.tool : JSON.stringify([m.tool, m.command]);
      const report = toolReport(m);
      const completeExit = report?.exitCode === 0 && report.signal === null && typeof report.output === 'string';
      const passed = isSuccess(m) && (m.tool === 'run_tests'
        ? completeExit && report?.status === 'passed'
        : m.exitCode === 0 && !m.termination && (!m.cwd || m.cwd === '.' || safeReadTargetPath(m.cwd)) &&
          (!requireTests || (completeExit && report?.command === m.command && report.cwd === (m.cwd ?? '.'))));
      const output = typeof report?.output === 'string' ? report.output : m.text;
      const outputState = testOutputState(output);
      const boundVersion = m.projectChange?.integratedVersion;
      const testScript = m.tool === 'run_tests' || packageTestCommand.test(m.command?.trim() ?? '');
      if (report?.status === 'failed' || outputState === 'failed') {
        attempts.set(key, { problem: { reason: failedProjectTest } });
      } else if (!passed) {
        attempts.set(key, { problem: { reason: '独立测试失败或结果待核实。' } });
      } else if (outputState === 'empty' || (requireTests && (testScript ? !packageScriptRanTests(version.workspace, m, report)
        : reportOnlyCommand(m.command!))) || (m.projectChange && (!boundVersion || !projectTestMatches(m, boundVersion)))) {
        attempts.set(key, { problem: { reason: '测试未运行或未绑定当前集成版本。' } });
      } else {
        attempts.set(key, { receipt: { id: m.id, tool: m.tool } });
      }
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
  if (requireTests && !receipts.some(isTestReceipt))
    problems.push({ reason: missingProjectTest });
  else if (!receipts.length || (!receipts.some(isTestReceipt) && !coversEveryFile))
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
    evidenceVersion: evidenceVersionFor(version),
    scope: { ...scope }, checker: { ...checker }, version, receipts: [], pdfs, problems,
  };
  if (problems.length) return result;
  const requireTests = requiresProjectTests(scope);
  const receipts = checkReceipts(messages, version, shellCommands, before.capturedAt, requireTests);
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
  const ids = new Set(result.receipts.filter(isTestReceipt).map((receipt) => receipt.id));
  const tests = messages.filter((m) => ids.has(m.id));
  if (tests.length && (requireTests || requireProjectVersion || tests.some((m) => m.projectTestVersion || m.projectChange))) {
    // The delivered bytes may still be identical after the source or regression tests change.
    const live = await projectVersion(version.workspace).catch(() => undefined);
    if (!live || tests.some((m) => !projectTestMatches(m, live)))
      problems.push({ reason: changedProjectTest });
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
    check.scope.requirement !== scope.requirement || requiresProjectTests(check.scope) !== requiresProjectTests(scope)) {
    problems.push({ reason: '当前要求版本缺少独立检查。' });
  } else {
    if (outdatedDeliveryCheck(scope, expected, check))
      problems.push({ reason: '独立回执使用旧版校验规则，需要重新执行当前核验。' });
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
    if (requiresProjectTests(scope)) {
      const reason = !check.receipts.some(isTestReceipt) ? missingProjectTest :
        !/^[a-f0-9]{64}$/.test(check.projectVersion ?? '') ? changedProjectTest : undefined;
      if (reason && !problems.some((item) => item.reason === reason)) problems.push({ reason });
    }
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
    const version = archiveId(scope, producer, expected.key, file.path);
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
  if (kind==='text' && !['.txt','.text','.md','.markdown','.csv','.tsv','.json','.jsonl'].includes(extension)) return;
  const text = kind==='xlsx' ? extractOfficeText('.xlsx',bytes).text :
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (text.includes('\0')) throw Error('归档文件无法作为文本预览。');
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
