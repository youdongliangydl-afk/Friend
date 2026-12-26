import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { FileWriteNotApplied, type FileProposal } from '../contracts';
import { WorkspaceFiles } from '../tools/files';
import {
  supportsIsolatedBuild, type ProjectVerificationBaseline, type ProjectVerificationResult,
  type captureProjectVerification, type verifyProjectBuild,
} from '../tools/project-integration';
import { active, type StoredSession } from './catalog';
import type { FollowupAction, ProjectFollowupCase, ProjectFollowupRequest, ProjectFollowupView } from './project-followup-contract';
import {
  buildCoordinates, buildFailure, buildReceipt, diagnoseBody, diagnosisResult,
  type BuildFailure, type FollowupPatch,
} from './project-followup-evidence';
import type { Message, Pending } from './shared';

type Grant = { owner: string; workspace: string; generation: string; identity: string };
type Source = { id: string; owner: string; workspace: string; generation: string; paused: number };
type Case = Omit<ProjectFollowupCase, 'sourceTitle' | 'controls'> & {
  revision?: string;
  retry?: boolean;
  restoreDiagnosis?: boolean;
  lastFailure?: BuildFailure;
  verificationContext?: { hashes: Record<string, string>; changed: boolean };
  owner: string;
  generation: string;
  failure: BuildFailure;
  initialHashes: Record<string, string>;
  patch?: FollowupPatch & { hash: string };
  intent?: NonNullable<ProjectFollowupCase['repair']>;
  verificationApproval?: string;
};
type BuildProof = {
  approvalId: string;
  control: AbortController;
  baseline: Promise<ProjectVerificationBaseline | undefined>;
};
type BuildStart = {
  source: Source;
  requestId: string;
  command: string;
  cwd: string;
  commandText?: string;
  incident?: { id: string; version: string; repairMatches: boolean };
  proof?: BuildProof;
};
type DecisionResponse = { kind: 'choice'; choiceId: string } | { kind: 'reject' } | { kind: 'supplement'; text: string };

export interface FollowupDecision {
  ownerId: string;
  key: string;
  title: string;
  detail: string;
  choices: { id: string; label: string; detail?: string }[];
  current(): boolean;
  resolve(response: DecisionResponse): Promise<void | 'uncertain'>;
}

type Host = {
  ready?(): boolean;
  owner(): string | undefined;
  session(id: string): StoredSession | undefined;
  sessions(): Iterable<StoredSession>;
  excluded(owner: string, id: string): boolean;
  identity(workspace: string): string;
  canEdit(s: StoredSession): boolean;
  readyToEdit(s: StoredSession): boolean;
  clean(workspace: string, path: string): boolean;
  open(source: StoredSession, readFiles: string[]): string;
  launch(id: string, requestId: string, text: string): void;
  stop(id: string): void;
  messages(id: string): readonly Message[];
  changed(): void;
  decide(decision: FollowupDecision): void;
  verification?: {
    snapshot: typeof captureProjectVerification;
    verified?(source: StoredSession, approval: string, callId: string, version: string, retained: string): void;
    run(input: Omit<Parameters<typeof verifyProjectBuild>[0], 'recoveryRoot'>): Promise<ProjectVerificationResult>;
  };
};

const activeStatuses = ['queued', 'diagnosing', 'waiting', 'approval', 'applying', 'verifying', 'conflict'];
const id = (value: unknown): value is string => typeof value === 'string' && /^[\w:-]{1,160}$/.test(value);
function parseRequest(raw: unknown): ProjectFollowupRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('主动跟进操作无效。');
  const a = raw as Partial<ProjectFollowupRequest>;
  if (id(a.ownerId) && (a.op === 'read' || a.op === 'recent') && Object.keys(a).length === 2) return a as ProjectFollowupRequest;
  if (a.op === 'case' && id(a.ownerId) && id(a.caseId) && id(a.token) &&
    (a.action === 'check' || a.action === 'retry' || a.action === 'stop') && Object.keys(a).length === 5) return a as ProjectFollowupRequest;
  if (
    id(a.ownerId) && (a.op === 'project' || a.op === 'pause') &&
    typeof a.workspace === 'string' && a.workspace.length <= 4096 && !a.workspace.includes('\0') &&
    (a.op === 'project' ? typeof a.enabled === 'boolean' : 'paused' in a && typeof a.paused === 'boolean') &&
    ((id(a.sessionId) && Object.keys(a).length === 5) ||
      (a.op === 'project' && !a.enabled && a.sessionId === undefined && Object.keys(a).length === 4))
  ) return a as ProjectFollowupRequest;
  throw Error('主动跟进操作无效。');
}

function ordinary(s: StoredSession | undefined): s is StoredSession {
  return !!s && s.kind === 'chat' && !s.privateAssignmentHistory && !s.temporary && !s.archived && !s.parentId && !s.isChild &&
    !s.taskId && !s.managed && !s.takeover && !s.delegationRoot && !s.projectDiagnosis;
}

function diagnosable(s: StoredSession | undefined): s is StoredSession {
  return ordinary(s) && !s.goal && !s.quota &&
    (!s.workMode || s.workMode === 'normal') &&
    (!s.agentMode || ['standard', 'ptc'].includes(s.agentMode)) &&
    !s.disabledTools?.includes('read') && s.status !== 'interrupted' && s.status !== 'failed';
}

function autoBuildPermission(s: StoredSession | undefined): s is StoredSession {
  return diagnosable(s) && s.permission === 'allPermissions' && !s.readFiles && !s.disabledTools?.includes('run_shell');
}

function fileHash(workspace: string, path: string): string | undefined {
  try { return new WorkspaceFiles(workspace).readText(path, 512 * 1024).hash; }
  catch { return undefined; }
}

function evidenceHashes(session: StoredSession, failure: BuildFailure): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const path of new Set([...failure.locations.map((entry) => entry.path), ...failure.configuration])) {
    if (session.readFiles && !session.readFiles.includes(path)) continue;
    const hash = fileHash(session.workspace, path);
    if (hash) hashes[path] = hash;
  }
  return hashes;
}

// Retain at most two scoped sets. A later failure can expose a second source file,
// but it must not redefine the hashes against which the first edit was made.
function verificationInputs(item: Case) {
  return { ...item.verificationContext?.hashes, ...item.initialHashes };
}

function canReadInputs(session: StoredSession, item: Case): boolean {
  const allowed = session.readFiles;
  return !session.disabledTools?.includes('read') &&
    (!allowed || Object.keys(verificationInputs(item)).every((path) => allowed.includes(path)));
}

// Original Work builds have no isolated snapshot. Bind the receipt to the known inputs
// without reading unrelated files, and distinguish a later user fix from our own edit.
function buildVersion(item: Case) {
  const files = new WorkspaceFiles(item.workspace);
  const inputs = verificationInputs(item);
  const paths = new Set(Object.keys(inputs));
  if (item.repair) paths.add(item.repair.path);
  // Older records saved the last error location without its input hash.
  const unbound = item.lastFailure?.locations.some(({ path }) => !paths.has(path));
  let repairMatches = !!item.repair && !item.verificationContext?.changed && !unbound;
  const versions = [...paths].map((path) => {
    try {
      const snapshot = files.readVersionedSnapshot(path, 512 * 1024);
      const expected = path === item.repair?.path ? item.repair.afterHash : inputs[path];
      if (snapshot.hash !== expected) repairMatches = false;
      return [path, snapshot.identity, snapshot.hash];
    } catch { repairMatches = false; return [path, null]; }
  });
  return { id: item.id, version: JSON.stringify(versions), repairMatches };
}

function patchCurrent(item: Case): boolean {
  const patch = item.patch;
  return !!patch && fileHash(item.workspace, patch.path) === patch.hash &&
    Object.entries(item.initialHashes).every(([path, hash]) => path === patch.path || fileHash(item.workspace, path) === hash);
}

function smallLocatedEdit(item: Case, patch: FollowupPatch, before: string): boolean {
  if (Math.max(patch.oldText.length, patch.newText.length) > 400) return false;
  const location = item.failure.locations.find((location) => location.path === patch.path);
  if (!location) return false;
  const start = before.indexOf(patch.oldText);
  if (start === -1) return false;
  const firstLine = before.slice(0, start).split(/\r\n|\r|\n/).length;
  const replacedLines = patch.oldText.split(/\r\n|\r|\n/).length;
  return firstLine <= location.line && location.line < firstLine + replacedLines;
}

export class ProjectFollowupService {
  private closed = false;
  private readonly controls = new Map<string, string>();
  private idleCheck?: NodeJS.Timeout;
  private timer?: NodeJS.Immediate;
  private readonly applying = new Map<string, AbortController>();
  private readonly repairProofs = new Map<string, BuildProof>();
  // No start from another authority or app process can authorize a late result.
  private readonly builds = new Map<string, BuildStart>();

  constructor(private readonly db: DatabaseSync, private readonly host: Host, private readonly now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_project_followup_grant(
        owner TEXT, workspace TEXT, generation TEXT NOT NULL, identity TEXT NOT NULL,
        PRIMARY KEY(owner,workspace)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_project_followup_source(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, generation TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_project_followup_case(
        id TEXT PRIMARY KEY, source TEXT NOT NULL, owner TEXT NOT NULL, generation TEXT NOT NULL,
        failure TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
        UNIQUE(source,failure)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_project_followup_case_owner ON pi_project_followup_case(owner,at);
    `);
    for (const item of this.casesWhere("json_extract(data,'$.status') IN ('queued','diagnosing','applying')")) {
      if (item.status === 'diagnosing') item.restoreDiagnosis = true;
      this.save(item, 'interrupted', '重启后需核对上一轮诊断或编辑记录。');
    }
    // A completed diagnosis can be displayed again; an unstarted auto-edit is not replayed.
    for (const item of this.casesWhere("json_extract(data,'$.status')='waiting'")) {
      this.save(item, 'approval', '应用已排查的修改需要重新确认。');
    }
    for (const item of this.casesWhere("json_extract(data,'$.status')='verifying'")) {
      this.leaveVerification(item, '应用重启后请在原项目核对构建结果。');
    }
  }

  private grant(owner: string, workspace: string): Grant | undefined {
    const row = this.db.prepare('SELECT * FROM pi_project_followup_grant WHERE owner=? AND workspace=?').get(owner, workspace) as Grant | undefined;
    if (!row) return;
    try { if (this.host.identity(workspace) === row.identity) return row; }
    catch { /* The saved directory no longer identifies the same project. */ }
  }

  /** Candidate directories authorized specifically for new-session R2 follow-up. */
  authorizedProjects(owner: string): string[] {
    if (this.closed || owner !== this.host.owner()) return [];
    const grants = this.db.prepare('SELECT workspace FROM pi_project_followup_grant WHERE owner=? ORDER BY workspace').all(owner);
    return grants.map((row) => String(row.workspace)).filter((workspace) => !!this.grant(owner, workspace));
  }

  private source(sessionId: string): Source | undefined {
    return this.db.prepare('SELECT * FROM pi_project_followup_source WHERE id=?').get(sessionId) as Source | undefined;
  }

  private authority(source: Source | undefined): StoredSession | undefined {
    if (this.closed || !source || source.owner !== this.host.owner() || this.host.excluded(source.owner, source.id)) return;
    if (this.grant(source.owner, source.workspace)?.generation !== source.generation) return;
    const session = this.host.session(source.id);
    if (ordinary(session) && session.workspace === source.workspace) return session;
  }

  private current(item: Case): StoredSession | undefined {
    const enrolled = this.source(item.sourceId);
    if (!enrolled || enrolled.generation !== item.generation || enrolled.paused ||
      enrolled.owner !== item.owner || enrolled.workspace !== item.workspace ||
      (item.diagnosticId && this.host.excluded(item.owner, item.diagnosticId))) return;
    const session = this.authority(enrolled);
    if (diagnosable(session) && canReadInputs(session, item)) return session;
  }

  enroll(session: StoredSession) {
    const owner = this.host.owner();
    if (!owner || this.closed || !ordinary(session) || this.host.excluded(owner, session.id)) return;
    const grant = this.grant(owner, session.workspace);
    if (!grant) return;
    this.db.prepare('INSERT OR IGNORE INTO pi_project_followup_source VALUES(?,?,?,?,0)')
      .run(session.id, owner, session.workspace, grant.generation);
    this.host.changed();
  }

  pause(sessionId: string) {
    if (this.closed || !this.source(sessionId)) return;
    this.db.prepare('UPDATE pi_project_followup_source SET paused=1 WHERE id=?').run(sessionId);
    this.invalidate();
    this.host.changed();
  }

  handle(raw: unknown): ProjectFollowupView {
    const request = parseRequest(raw);
    const owner = this.host.owner();
    if (this.closed || !owner || request.ownerId !== owner) throw Error('请在当前已启用的个人助理中操作。');
    if (request.op === 'case') {
      this.act(owner, request.caseId, request.token, request.action);
    } else if (request.op === 'project' && !request.enabled) {
      this.db.prepare('DELETE FROM pi_project_followup_grant WHERE owner=? AND workspace=?').run(owner, request.workspace);
      this.invalidate();
      this.host.changed();
    } else if (request.op !== 'read' && request.op !== 'recent') {
      const session = request.sessionId ? this.host.session(request.sessionId) : undefined;
      if (!ordinary(session) || session.workspace !== request.workspace) throw Error('请重新选择当前项目中的普通会话。');
      if (request.op === 'project') {
        if (this.host.excluded(owner, session.id)) throw Error('请从可见的项目会话启用主动跟进。');
        const identity = this.host.identity(session.workspace);
        if (!this.grant(owner, session.workspace)) {
          this.db.prepare('INSERT OR REPLACE INTO pi_project_followup_grant VALUES(?,?,?,?)')
            .run(owner, session.workspace, randomUUID(), identity);
        }
      } else {
        const source = this.source(session.id);
        if (!this.authority(source)) throw Error('这条会话已无有效主动跟进授权。');
        this.db.prepare('UPDATE pi_project_followup_source SET paused=? WHERE id=?')
          .run(Number(request.paused), session.id);
      }
      this.invalidate();
      this.host.changed();
    }

    const recent = request.op === 'recent' || request.op === 'case';
    const sources = recent ? [] :
      (this.db.prepare('SELECT * FROM pi_project_followup_source WHERE owner=?').all(owner) as Source[])
      .filter((candidate) => this.authority(candidate))
      .map(({ id: sessionId, paused }) => ({ id: sessionId, paused: !!paused }));
    const cases: ProjectFollowupCase[] = [];
    for (const item of this.casesWhere('owner=? ORDER BY at DESC LIMIT 80', owner)) {
      const enrolled = this.source(item.sourceId);
      const source = this.authority(enrolled);
      if (!source || enrolled?.generation !== item.generation || item.status === 'cancelled') continue;
      if ((item.diagnosticId && this.host.excluded(owner, item.diagnosticId)) || !canReadInputs(source, item)) continue;
      const { owner: _owner, generation, failure, initialHashes, patch, intent, verificationApproval,
        revision, retry, lastFailure, verificationContext, restoreDiagnosis, ...view } = item;
      // Keep the original Work link available when a session itself is interrupted.
      // A link does not authorize a retry. act() always checks the live source again.
      const actions = diagnosable(source) ? this.actions(item) : [];
      cases.push({ ...view, sourceTitle: source.title,
        ...(!enrolled.paused && { controls: { token: this.token(item), actions } }) });
    }
    if (recent) {
      // A collapsed board needs no list of other conversations or grant candidates.
      const priority = (item: ProjectFollowupCase) => activeStatuses.includes(item.status) ? 2 :
        ['interrupted', 'verification-failed', 'applied', 'diagnosed'].includes(item.status) ? 1 : 0;
      cases.sort((a, b) => priority(b) - priority(a) || b.at - a.at);
      return { ownerId: owner, projects: [], targets: [], sources: [], cases: cases.slice(0, 3) };
    }
    const targets = [...this.host.sessions()]
      .filter((session) => ordinary(session) && !this.host.excluded(owner, session.id))
      .map(({ id: candidateId, workspace, title }) => ({ id: candidateId, workspace, title }));
    return { ownerId: owner, projects: this.authorizedProjects(owner), targets, sources, cases };
  }

  private token(item: Case) {
    const token = this.controls.get(item.id) ?? randomUUID();
    this.controls.set(item.id, token);
    return token;
  }

  private actions(item: Case): FollowupAction[] {
    switch (item.status) {
      case 'queued': case 'diagnosing': return ['stop'];
      case 'waiting': case 'applied': return ['check', 'stop'];
      case 'diagnosed': case 'interrupted': case 'verification-failed':
        return [
          ...(item.patch || item.repair || item.intent ? ['check' as const] : []),
          ...(!item.intent || item.repair ? ['retry' as const] : []), 'stop',
        ];
      case 'declined': return ['retry'];
      case 'verified': return item.repair ? ['check'] : [];
      default: return [];
    }
  }

  private act(owner: string, id: string, token: string, action: FollowupAction) {
    const item = this.case(id);
    const source = item && this.current(item);
    if (!item || !source || item.owner !== owner || this.controls.get(item.id) !== token || !this.actions(item).includes(action))
      throw Error('这条跟进已变化，请刷新后核对。');
    if (action === 'stop') this.cancel(item, 'declined');
    else if (action === 'retry') this.retry(item, source);
    else this.checkFile(item, source);
    this.wake();
  }

  private retry(item: Case, source: StoredSession) {
    const diagnosis = item.diagnosticId && this.host.session(item.diagnosticId);
    if (diagnosis && active(diagnosis)) throw Error('上次排查仍在运行，请稍后核对。');
    this.discardBuildProof(item.id);
    if (item.repair) (item.previousRepairs ??= []).push({
      ...item.repair, verificationId: item.verificationId, isolatedVerification: item.isolatedVerification,
    });
    // Re-diagnose only from a real failure and fresh scoped reads. Neither an earlier
    // edit approval nor an automatic build policy proof transfers to this attempt.
    item.failure = item.lastFailure ?? item.failure;
    item.initialHashes = evidenceHashes(source, item.failure);
    delete item.verificationContext;
    item.retry = true;
    delete item.restoreDiagnosis;
    delete item.diagnosticId;
    delete item.diagnosticReplyId;
    delete item.diagnosticReadId;
    delete item.reason;
    delete item.patch;
    delete item.intent;
    delete item.checked;
    delete item.repair;
    delete item.verificationApproval;
    delete item.verificationId;
    delete item.isolatedVerification;
    this.save(item, 'queued');
  }

  private checkFile(item: Case, source: StoredSession) {
    const edit = item.repair ?? item.intent;
    const path = edit?.path ?? item.patch?.path;
    if (!path || (source.readFiles && !source.readFiles.includes(path))) throw Error('没有可核对的文件。');
    const hash = fileHash(item.workspace, path);
    const matches = !hash ? 'unknown' : hash === edit?.afterHash ? 'after' :
      hash === (edit?.beforeHash ?? item.patch?.hash) ? 'before' : 'other';
    item.checked = { path, hash, matches };
    if (item.status === 'verified') return this.save(item, 'verified', '构建回执仅对应当时版本。');
    if (matches === 'unknown') return this.save(item, item.status, '无法读取原文件，未执行修改或构建。');
    if (matches === 'after' && edit) {
      if (!item.repair) {
        item.repair = { ...edit, observedOnly: true };
        return this.save(item, 'applied', '文件与拟改版本一致，写入来源未知。没有重放修改，仍需构建复验。');
      }
      return this.save(item, item.status, item.note);
    }
    if (item.repair || matches !== 'before' || !item.patch)
      return this.save(item, 'conflict', '当前文件和拟改版本不一致，未覆盖已有改动。');
    if (item.status === 'waiting') return this.save(item, 'waiting', '文件仍与诊断一致，项目空闲后继续。');
    if (!this.host.canEdit(source)) return this.save(item, 'diagnosed', '原会话仅允许排查，未修改文件。');
    this.save(item, 'approval', '当前文件与修改前一致，需要重新确认修改。');
  }

  private casesWhere(where: string, ...args: (string | number)[]): Case[] {
    return this.db.prepare('SELECT data FROM pi_project_followup_case WHERE ' + where).all(...args)
      .map(({ data }) => JSON.parse(String(data)) as Case);
  }

  private case(id: string): Case | undefined {
    return this.casesWhere('id=?', id)[0];
  }

  private save(item: Case, status: Case['status'], note?: string) {
    this.controls.delete(item.id);
    item.revision = randomUUID();
    item.status = status;
    item.note = note;
    if (['diagnosed', 'declined', 'conflict', 'cancelled', 'interrupted', 'recovered'].includes(status))
      this.discardBuildProof(item.id);
    this.db.prepare('UPDATE pi_project_followup_case SET data=? WHERE id=?').run(JSON.stringify(item), item.id);
    this.host.changed();
  }

  private latest(source: Source, build: { command: string; cwd: string }): Case | undefined {
    return this.casesWhere(`source=? AND generation=? AND json_extract(data,'$.command')=?
      AND json_extract(data,'$.cwd')=? ORDER BY at DESC,rowid DESC LIMIT 1`,
      source.id, source.generation, build.command, build.cwd)[0];
  }

  /** Called only for a durable, approved policy decision issued for this exact original tool call. */
  buildApproved(session: StoredSession, requestId: string, approval: Pending) {
    if (this.closed || !this.host.verification || !autoBuildPermission(session) ||
      approval.kind !== 'approval' || approval.tool !== 'run_shell' || approval.risk !== 'execute' || !approval.callId) return;
    const started = this.builds.get(session.id + '\0' + approval.callId);
    const source = this.source(session.id);
    if (
      !started || started.proof || started.incident || started.requestId !== requestId || !source || source.paused ||
      started.source.generation !== source.generation || !this.authority(source) ||
      approval.detail !== started.commandText || !supportsIsolatedBuild(approval.detail) ||
      approval.target !== resolve(session.workspace, started.cwd)
    ) return;
    const control = new AbortController();
    started.proof = {
      approvalId: approval.id,
      control,
      baseline: this.host.verification.snapshot(session.workspace, control.signal, started).catch(() => undefined),
    };
  }

  message(session: StoredSession, message: Message, requestId: string) {
    if (this.closed) return;
    const coordinates = buildCoordinates(message);
    if (!coordinates) return;
    const key = session.id + '\0' + coordinates.callId;
    const started = this.builds.get(key);
    if (!message.running) {
      this.builds.delete(key);
      if (started) {
        const failure = this.finishBuild(session, message, requestId, started, coordinates);
        if (started.proof && failure) {
          this.repairProofs.set(failure.id, started.proof);
        } else {
          started.proof?.control.abort();
        }
      }
      return;
    }
    const source = this.source(session.id);
    if (!source || source.paused || !diagnosable(session) || !this.authority(source)) return;
    if (started || !id(coordinates.callId) || !requestId) return;
    const run: BuildStart = { source, requestId, ...coordinates, commandText: message.command };
    const previous = this.latest(source, coordinates);
    if (previous && !['verified', 'recovered', 'cancelled'].includes(previous.status) && this.current(previous)) {
      if (previous.status === 'verifying') this.leaveVerification(previous, '原会话已开始构建，等待原会话回执。');
      run.incident = buildVersion(previous);
    }
    this.builds.set(key, run);
  }

  private finishBuild(
    session: StoredSession, message: Message, requestId: string, started: BuildStart,
    coordinates: NonNullable<ReturnType<typeof buildCoordinates>>,
  ): Case | undefined {
    const source = this.source(session.id);
    if (!source || source.paused || !diagnosable(session) || !this.authority(source)) return;
    if (started.requestId !== requestId || started.source.generation !== source.generation ||
      started.command !== coordinates.command || started.cwd !== coordinates.cwd) return;
    const receipt = buildReceipt(message);
    if (!receipt) return;
    if (!id(receipt.id) || !id(receipt.callId)) return;
    const previous = this.latest(source, coordinates);
    if (started.incident) {
      if (!previous || started.incident.id !== previous.id || !this.current(previous) ||
        ['verified', 'recovered', 'cancelled', 'applying'].includes(previous.status)) return;
      if (started.incident.version !== buildVersion(previous).version) {
        if (previous.status !== 'declined' && (previous.repair || previous.patch)) this.save(previous, 'conflict', '构建期间相关文件已变化，未采用这次回执。');
        return;
      }
      if (receipt.exitCode === 0) {
        previous.verificationId = message.id;
        if (started.incident.repairMatches && previous.repair) this.save(previous, 'verified');
        else this.cancel(previous, 'recovered');
        return;
      }
      if (previous.status === 'declined') return;
      if (previous.failureId === receipt.id || previous.latestFailure?.id === receipt.id) return;
      previous.lastFailure = buildFailure(receipt, message, session.workspace);
      previous.latestFailure = { id: receipt.id, exitCode: receipt.exitCode, count: (previous.latestFailure?.count ?? 1) + 1 };
      if (previous.status === 'queued' && previous.lastFailure.locations.length &&
        JSON.stringify(previous.lastFailure.locations) !== JSON.stringify(previous.failure.locations)) {
        // Nothing was dispatched yet. Use the latest evidence for the one read-only
        // diagnosis, without carrying an earlier build's verification authority over.
        this.discardBuildProof(previous.id);
        delete previous.verificationApproval;
        previous.failure = previous.lastFailure;
        previous.initialHashes = evidenceHashes(session, previous.failure);
      }
      // A new error can change the set of known inputs. Do not silently adopt a
      // user's correction as our baseline when a subsequent build still fails.
      if (previous.repair) previous.verificationContext = {
        hashes: evidenceHashes(session, previous.lastFailure), changed: !started.incident.repairMatches,
      };
      if (previous.repair && started.incident.repairMatches) {
        previous.verificationId = message.id;
        this.save(previous, 'verification-failed', '原会话复验仍失败，未重复派工。');
      } else if (previous.repair) {
        this.save(previous, 'conflict', '无法确认当前文件与修复版本一致，最新构建仍失败。');
      } else if (!this.retireStalePatch(previous)) {
        this.save(previous, previous.status, previous.note);
      }
      return;
    }
    // Concurrent starts or a late result cannot create another helper for an open incident.
    if (receipt.exitCode === 0 || (previous && !['verified', 'recovered', 'cancelled'].includes(previous.status))) return;
    const failure = buildFailure(receipt, message, session.workspace);
    const initialHashes = evidenceHashes(session, failure);
    const item: Case = {
      id: randomUUID(), owner: source.owner, generation: source.generation, sourceId: source.id,
      workspace: source.workspace, failureId: receipt.id, command: receipt.command, cwd: receipt.cwd,
      exitCode: receipt.exitCode, status: 'queued', at: this.now(), failure, initialHashes,
    };
    if (started.proof && autoBuildPermission(session) && started.commandText === message.command)
      item.verificationApproval = started.proof.approvalId;
    if (this.db.prepare('INSERT OR IGNORE INTO pi_project_followup_case VALUES(?,?,?,?,?,?,?)')
      .run(item.id, item.sourceId, item.owner, item.generation, item.failureId, item.at, JSON.stringify(item)).changes) {
      this.host.changed();
      this.wake();
      if (item.verificationApproval) return item;
    }
  }

  settled(session: StoredSession) {
    if (this.closed) return;
    if (session.projectDiagnosis) {
      const item = this.casesWhere("json_extract(data,'$.diagnosticId')=? AND json_extract(data,'$.status')='diagnosing'", session.id)[0];
      if (item) this.collect(item, session);
    }
    for (const [key, build] of this.builds) {
      if (build.source.id !== session.id) continue;
      build.proof?.control.abort();
      this.builds.delete(key);
    }
    this.wake();
  }

  // A repeated build can move to a different compiler error while the original
  // diagnosis is running, waiting for the project, or awaiting the user's choice.
  private retireStalePatch(item: Case): boolean {
    const patch = item.patch;
    if (!patch || item.intent || item.repair || !item.lastFailure?.locations.length) return false;
    const target = item.failure.locations.find((location) => location.path === patch.path);
    if (target && item.lastFailure.locations.some((location) =>
      location.path === target.path && location.line === target.line &&
      (!location.code || !target.code || location.code === target.code))) return false;
    delete item.patch;
    this.save(item, 'diagnosed', '最新构建的报错位置或错误码已变化，旧建议已失效。可按最新回执重新排查。');
    return true;
  }

  private collect(item: Case, diagnosis: StoredSession) {
    const source = this.current(item);
    if (!source || this.host.excluded(item.owner, diagnosis.id)) return this.cancel(item);
    if (diagnosis.status !== 'idle') return this.save(item, 'interrupted', '排查会话没有得到可核对的结果。');
    const messages = this.host.messages(diagnosis.id);
    const reply = messages.findLast((message) => message.role === 'assistant' && message.finalAnswer && !message.error);
    if (!reply) return this.save(item, 'diagnosed', '排查没有返回可核对的结论。');
    item.diagnosticReplyId = reply.id;
    const { reason, patch } = diagnosisResult(reply.text);
    item.reason = reason;
    if (!patch || !item.failure.locations.some((location) => location.path === patch.path))
      return this.save(item, 'diagnosed', '没有可安全应用的修改，未改动项目。');
    const receipt = messages.findLast((message) => message.role === 'tool' && message.tool === 'read' &&
      !message.running && !message.error && !message.priorWorkspace && message.file === patch.path &&
      typeof message.hash === 'string' && /^[a-f0-9]{64}$/.test(message.hash));
    if (!receipt || !diagnosis.readFiles?.includes(patch.path))
      return this.save(item, 'diagnosed', '补丁缺少相关源文件的读取依据。');
    item.diagnosticReadId = receipt.id;
    item.patch = { ...patch, hash: receipt.hash! };
    if (this.retireStalePatch(item)) return;
    if (!this.host.canEdit(source))
      return this.save(item, 'diagnosed', '原会话仅允许排查。可在 Work 自行修复并复验，或在原权限允许编辑后核对建议。');
    if (item.retry || item.status === 'interrupted')
      return this.save(item, 'approval', '已按当前文件核对建议，需确认后才会修改。');
    this.save(item, 'waiting');
  }

  private cancel(item: Case, status: 'cancelled' | 'recovered' | 'declined' = 'cancelled') {
    this.applying.get(item.id)?.abort();
    this.discardBuildProof(item.id);
    this.save(item, status);
    const diagnosis = item.diagnosticId ? this.host.session(item.diagnosticId) : undefined;
    if (diagnosis?.projectDiagnosis && active(diagnosis)) this.host.stop(diagnosis.id);
  }

  invalidate() {
    if (this.closed) return;
    for (const id of this.controls.keys()) {
      const item = this.case(id);
      const source = item && this.source(item.sourceId);
      const session = this.authority(source);
      if (!source || source.paused || !session || source.generation !== item?.generation || !canReadInputs(session, item) ||
        (item.diagnosticId && this.host.excluded(item.owner, item.diagnosticId))) this.controls.delete(id);
    }
    for (const [key, build] of this.builds) {
      const source = this.source(build.source.id);
      const session = this.authority(source);
      if (source?.generation !== build.source.generation || source.paused || !diagnosable(session)) {
        build.proof?.control.abort();
        this.builds.delete(key);
      } else if (!autoBuildPermission(session)) {
        build.proof?.control.abort();
        build.proof = undefined;
      }
    }
    for (const item of this.casesWhere("json_extract(data,'$.status') IN (" + activeStatuses.map(() => '?').join(',') + ')', ...activeStatuses)) {
      const source = this.current(item);
      if (item.status === 'verifying') {
        if (!this.readyForVerification(item))
          this.leaveVerification(item, '会话状态或授权已变化，待在原项目复验。');
        continue;
      }
      if (!source) {
        this.cancel(item);
      } else if (item.status !== 'conflict' && item.patch && !this.host.canEdit(source)) {
        this.applying.get(item.id)?.abort();
        this.discardBuildProof(item.id);
        this.save(item, 'diagnosed', '原会话的当前权限仅允许排查。');
      } else if (!autoBuildPermission(source)) {
        this.discardBuildProof(item.id);
      }
    }
  }

  wake() {
    if (this.closed || this.timer) return;
    this.timer = setImmediate(() => {
      this.timer = undefined;
      void this.advance().catch(() => { /* Follow-up must not disrupt the source session. */ });
    });
    this.timer.unref();
  }

  async advance() {
    if (this.closed || this.host.ready?.() === false) return;
    this.invalidate();
    const owner = this.host.owner();
    if (!owner) return;
    for (const item of this.casesWhere(`owner=? AND (json_extract(data,'$.status') IN ('queued','waiting','approval','conflict')
      OR (json_extract(data,'$.status')='interrupted' AND json_extract(data,'$.checked') IS NULL
        AND (json_extract(data,'$.intent') IS NOT NULL OR json_extract(data,'$.restoreDiagnosis')=1))) ORDER BY at`, owner)) {
      // Another event can settle, pause or resolve a later row while we await an edit.
      if (this.closed) return;
      if (this.case(item.id)?.revision !== item.revision) continue;
      const source = this.current(item);
      if (!source) continue;
      if (item.restoreDiagnosis) {
        delete item.restoreDiagnosis;
        const diagnosis = item.diagnosticId && this.host.session(item.diagnosticId);
        if (diagnosis && diagnosis.projectDiagnosis && diagnosis.workspace === item.workspace && diagnosis.status === 'idle') {
          try { this.collect(item, diagnosis); }
          catch { this.save(item, 'interrupted', '排查回执无法核实，未重新派工。'); }
        } else this.save(item, 'interrupted', '排查没有完整回执，未重新派工。');
      } else if (item.status === 'interrupted') {
        this.checkFile(item, source);
      } else if (item.status === 'queued') {
        try {
          // Persist the diagnosis session and its link before sending model input.
          item.diagnosticId = this.host.open(source, Object.keys(item.initialHashes));
          this.save(item, 'diagnosing');
          this.host.launch(item.diagnosticId, 'followup:' + (item.retry ? randomUUID() : item.id), diagnoseBody(item.failure));
        } catch {
          this.save(item, 'interrupted', '排查会话未能启动，需检查原记录。');
        }
      } else if (item.status === 'conflict') {
        this.publishConflict(item, source);
      } else if (this.retireStalePatch(item)) {
        continue;
      } else if (item.status === 'waiting' && (source.status !== 'idle' || !this.host.readyToEdit(source))) {
        // A busy project can still change or recover. Avoid reading or asking about an intermediate edit.
        if (!this.idleCheck) {
          this.idleCheck = setTimeout(() => {
            this.idleCheck = undefined;
            this.wake();
          }, 3000);
          this.idleCheck.unref();
        }
      } else if (item.patch && !patchCurrent(item)) {
        this.save(item, 'conflict', '诊断后文件已变化，旧建议已失效。');
        this.publishConflict(item, source);
      } else if (item.status === 'approval') {
        this.publish(item, source);
      } else {
        if (!this.host.canEdit(source) || !item.patch) {
          this.discardBuildProof(item.id);
          this.save(item, 'diagnosed');
          continue;
        }
        if (
          source.permission === 'ask' || item.initialHashes[item.patch.path] !== item.patch.hash ||
          !this.host.clean(item.workspace, item.patch.path)
        ) {
          this.discardBuildProof(item.id);
          this.save(item, 'approval');
          this.publish(item, source);
        } else {
          await this.apply(item.id, 'automatic');
        }
      }
    }
  }

  private publishConflict(item: Case, source: StoredSession) {
    const live = () => {
      if (this.closed) return;
      const candidate = this.case(item.id);
      if (candidate?.status === 'conflict' && candidate.revision === item.revision && this.current(candidate)) return candidate;
    };
    this.host.decide({
      ownerId: item.owner,
      key: 'project-followup:conflict:' + (item.revision ?? item.id),
      title: source.title.slice(0, 730) + ' · 构建版本冲突',
      detail: [item.workspace, item.command, item.repair?.path ?? item.patch?.path, item.note,
        '不会覆盖现有文件。重新排查只读取相关文件，修改前需再次确认。'].filter(Boolean).join('\n'),
      choices: [{ id: 'retry', label: '按当前文件重新排查' }, { id: 'keep', label: '保留现状，停止本次跟进' }],
      current: () => !!live(),
      resolve: async (response) => {
        const candidate = live();
        if (!candidate) throw Error('构建版本决定已失效。');
        if (response.kind === 'choice' && response.choiceId === 'retry') this.retry(candidate, this.current(candidate)!);
        else if (response.kind === 'reject' || (response.kind === 'choice' && response.choiceId === 'keep'))
          this.cancel(candidate, 'declined');
        else throw Error('请使用当前核对选项。');
        this.wake();
      },
    });
  }

  private publish(item: Case, source: StoredSession) {
    if (!item.patch || !this.host.canEdit(source)) return;
    const { path, oldText, newText } = item.patch;
    this.host.decide({
      ownerId: item.owner,
      key: 'project-followup:' + (item.revision ?? item.id),
      title: source.title.slice(0, 730) + ' · 构建修复',
      detail: [item.workspace.slice(0, 2000), item.command, item.note, item.reason, '文件 ' + path, '当前片段\n' + oldText, '拟改为\n' + newText].filter(Boolean).join('\n\n'),
      choices: [{ id: 'apply', label: '应用此修改' }, { id: 'keep', label: '保留诊断' }],
      current: () => {
        if (this.closed) return false;
        const candidate = this.case(item.id);
        const current = candidate && this.current(candidate);
        if (candidate?.status !== 'approval' || candidate.revision !== item.revision || !current || !this.host.canEdit(current))
          return false;
        if (patchCurrent(item)) return true;
        this.save(candidate, 'conflict', '诊断后文件已变化，旧建议已失效。');
        this.wake();
        return false;
      },
      resolve: async (response) => {
        const candidate = this.case(item.id);
        if (candidate?.status !== 'approval' || candidate.revision !== item.revision || !this.current(candidate))
          throw Error('修复决定已失效。');
        if (response.kind === 'reject' || (response.kind === 'choice' && response.choiceId === 'keep')) {
          this.discardBuildProof(item.id);
          this.save(candidate, 'declined');
          return;
        }
        if (response.kind !== 'choice' || response.choiceId !== 'apply') throw Error('请使用当前修复选项。');
        return this.apply(item.id, 'approved');
      },
    });
  }

  private discardBuildProof(id: string) {
    this.repairProofs.get(id)?.control.abort();
    this.repairProofs.delete(id);
  }

  private readyForVerification(item: Case): boolean {
    const source = this.current(item);
    return autoBuildPermission(source) && source.status === 'idle' && this.host.readyToEdit(source) &&
      !(item.diagnosticId && this.host.excluded(item.owner, item.diagnosticId));
  }

  private leaveVerification(item: Case, note: string) {
    this.discardBuildProof(item.id);
    if (item.isolatedVerification?.status === 'running') item.isolatedVerification.status = 'stale';
    this.save(item, 'applied', note);
  }

  private async verify(id: string, baseline: ProjectVerificationBaseline | undefined) {
    const proof = this.repairProofs.get(id);
    const runner = this.host.verification;
    if (!proof || !runner || this.closed) return;
    const item = this.case(id);
    if (item?.status !== 'applied' || item.isolatedVerification || !item.repair ||
      item.verificationApproval !== proof.approvalId || item.repair.mode !== 'automatic') {
      this.discardBuildProof(id);
      return;
    }
    const version = baseline?.editedVersion(item.repair.path, item.repair.beforeHash, item.repair.afterHash);
    if (!version || !this.readyForVerification(item) || proof.control.signal.aborted) {
      return this.leaveVerification(item, '无法确认隔离复验所需的项目版本，待在原项目复验。');
    }
    const attempt = { id: randomUUID(), version, status: 'running' as const };
    item.isolatedVerification = attempt;
    this.save(item, 'verifying');
    const current = () => {
      if (this.closed || proof.control.signal.aborted) return false;
      const live = this.case(id);
      return live?.status === 'verifying' && live.isolatedVerification?.id === attempt.id && this.readyForVerification(live);
    };
    const result = await runner.run({
      workspace: item.workspace, version, command: item.command, cwd: item.cwd, timeoutMs: item.failure.timeoutMs,
      signal: proof.control.signal, current,
    }).catch(() => ({ status: 'unavailable' as const }));
    if (this.closed) return;
    const live = this.case(id);
    if (!live || live.status !== 'verifying' || live.isolatedVerification?.id !== attempt.id) return;
    if (!current()) return this.leaveVerification(live, '项目状态已变化，待在原项目复验。');
    this.discardBuildProof(id);
    if (
      'version' in result && result.version === version && result.retainedId &&
      ((result.status === 'verified' && result.exitCode === 0) || result.status === 'failed')
    ) {
      live.isolatedVerification = {
        ...attempt, status: result.status, exitCode: result.exitCode,
        durationMs: result.durationMs, retainedId: result.retainedId,
      };
      live.verificationId = attempt.id;
      this.save(live, result.status === 'verified' ? 'verified' : 'verification-failed');
      const source = this.current(live);
      if (source && result.status === 'verified' && live.verificationApproval === proof.approvalId)
        runner.verified?.(source, proof.approvalId, live.failure.callId, version, result.retainedId);
    } else {
      live.isolatedVerification = { ...attempt, status: result.status === 'stale' ? 'stale' : 'unavailable' };
      this.save(live, 'applied', '隔离复验未取得当前版本的有效回执，待在原项目复验。');
    }
  }

  private async apply(id: string, mode: 'automatic' | 'approved'): Promise<void | 'uncertain'> {
    if (this.closed) throw Error('修复决定已失效。');
    const item = this.case(id);
    const expected = mode === 'automatic' ? 'waiting' : 'approval';
    const source = item && this.current(item);
    if (!item || !item.patch || item.status !== expected || !source || !this.host.canEdit(source))
      throw Error('修复决定已失效。');
    if (source.status !== 'idle' || !this.host.readyToEdit(source)) throw Error('项目仍有工作在运行，请稍后重新核对。');
    const patch = item.patch;
    const failConflict = () => {
      this.save(item, 'conflict', '文件版本或替换片段已变化，请核对原会话。');
      if (mode === 'approved') throw Error('文件已变化，此次修改没有执行。');
    };
    const control = new AbortController();
    this.applying.set(id, control);
    this.save(item, 'applying');
    let submitted = false;
    let waitForIdle = false;
    let baseline: ProjectVerificationBaseline | undefined;
    try {
      if (mode === 'automatic') baseline = await this.repairProofs.get(id)?.baseline;
      if (control.signal.aborted || this.case(id)?.status !== 'applying') throw Error('修复决定已失效。');
      const files = new WorkspaceFiles(item.workspace, {
        beforeRename: () => {
          const current = this.current(item);
          if (!current || !this.host.canEdit(current) || !patchCurrent(item)) control.abort();
          else if (current.status !== 'idle' || !this.host.readyToEdit(current)) {
            waitForIdle = mode === 'automatic';
            control.abort();
          } else if (mode === 'automatic' && (current.permission === 'ask' || !this.host.clean(item.workspace, patch.path)))
            control.abort();
          control.signal.throwIfAborted();
        },
      });
      let proposal: FileProposal;
      try {
        proposal = await files.propose({ id, name: 'edit_file', path: patch.path, oldText: patch.oldText, newText: patch.newText });
      } catch {
        if (!control.signal.aborted && this.case(id)?.status === 'applying') return failConflict();
        return;
      }
      if (control.signal.aborted || this.case(id)?.status !== 'applying') throw Error('修复决定已失效。');
      if (proposal.beforeHash !== patch.hash) return failConflict();
      if (mode === 'automatic' && !smallLocatedEdit(item, patch, proposal.before)) {
        this.discardBuildProof(item.id);
        this.save(item, 'approval', '建议修改超出了编译器指出的最小位置，等待你核对。');
        this.publish(item, source);
        return;
      }
      delete item.checked;
      item.intent = { path: proposal.path, beforeHash: proposal.beforeHash, afterHash: proposal.afterHash, mode };
      this.save(item, 'applying');
      submitted = true;
      const result = await files.execute(proposal, control.signal);
      if (this.closed) return;
      const persisted = this.case(id);
      if (!persisted) return;
      persisted.repair = { ...item.intent, afterHash: result.hash };
      const note = !this.repairProofs.has(id) ? (supportsIsolatedBuild(item.command)
        ? '未取得可沿用的持续构建授权或隔离依据，单次批准不会复用。' : '此命令不支持自动隔离复验。') : undefined;
      this.save(persisted, persisted.status === 'applying' ? 'applied' : persisted.status, persisted.note ?? note);
    } catch (error) {
      if (this.closed) return;
      const persisted = this.case(id);
      if (persisted?.status !== 'applying') {
        if (mode === 'approved') throw error;
        return;
      }
      if (waitForIdle) {
        // The pre-rename guard rejected the write. No edit was submitted to the filesystem.
        delete persisted.intent;
        return this.save(persisted, 'waiting');
      }
      if (control.signal.aborted || error instanceof FileWriteNotApplied) return failConflict();
      if (!submitted) throw error;
      this.save(item, 'interrupted', '编辑结果待核对，请检查文件版本。');
      return 'uncertain';
    } finally {
      this.applying.delete(id);
    }
    if (mode === 'automatic') await this.verify(id, baseline);
  }

  close() {
    this.closed = true;
    clearImmediate(this.timer);
    clearTimeout(this.idleCheck);
    for (const control of this.applying.values()) control.abort();
    for (const build of this.builds.values()) build.proof?.control.abort();
    for (const control of this.repairProofs.values()) control.control.abort();
    this.controls.clear();
    this.repairProofs.clear();
    this.builds.clear();
  }
}
