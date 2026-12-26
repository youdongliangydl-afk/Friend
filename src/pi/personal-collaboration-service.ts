import { randomUUID } from 'node:crypto';
import { digest, fingerprints, changesSince } from './personal-collaboration-changes';
import type { DeliveryProgress } from './delivery-journal';
import type { PiCatalog } from './catalog';
import type { PersonalBoardItem } from './personal-board-contract';
import {
  collaborationKinds,
  collaborationLayouts,
  collaborationSections,
  isCollaborationSections,
  type CollaborationKind,
  type CollaborationLayout,
  type CollaborationRecall,
  type CollaborationRequest,
  type CollaborationSource,
  type CollaborationTemplate,
  type CollaborationUse,
  type CollaborationView,
} from './personal-collaboration-contract';

type LiveSource = Omit<CollaborationSource, 'token'> & {
  projectVersion: string;
  deliveryId?: string;
};
type AuthorizedSource = LiveSource & { token: string };
export type CollaborationDelivery = Pick<DeliveryProgress,
  'id' | 'version' | 'required' | 'priority' | 'excluded' | 'roles' | 'label' | 'verified' | 'partial' | 'report'>;
export interface CollaborationExecution {
  matterId: string;
  sessionId: string;
  workspace: string;
  title: string;
  statusLabel: string;
  currentRunId?: string;
  runs: readonly { id: string; sessionId: string; delegationId?: string }[];
}
export interface CollaborationProjection {
  items: readonly PersonalBoardItem[];
  sources: readonly LiveSource[];
  deliveryStates?: ReadonlyMap<string, readonly CollaborationDelivery[]>;
  executions?: ReadonlyMap<string, CollaborationExecution>;
  /** Exact paths from the current read scope and their checked directory identities. */
  projects: ReadonlyMap<string, string>;
}
interface CollaborationHost {
  project(ownerId: string): CollaborationProjection;
  changed(): void;
  now?: () => number;
}
export interface CollaborationTurn {
  requestId: string | undefined;
  workspace?: string;
  matterId?: string;
  /** Host generated, never taken from model arguments. */
  dispatch?: { commandId: string; sessionId: string; taskId: string; runId: string };
}
type Preference = {
  id: string;
  project: string;
  project_version: string;
  source_matter: string;
  source_task: string;
  source_session: string;
  source_run: string;
  delivery_stamp: string | null;
  revision: number;
  enabled: number;
  kind: CollaborationKind;
  layout: CollaborationLayout;
  custom_sections: string | null;
  sections?: readonly string[];
  verify: number;
  read_request: string | null;
  read_matter: string | null;
  read_at: number | null;
};
const fields = {
  read: [],
  markSeen: ['token'],
  create: ['sourceTaskId', 'sourceRunId', 'sourceToken', 'kind', 'layout', 'verify'],
  edit: ['id', 'revision', 'layout', 'verify'],
  forget: ['id', 'revision'],
  setEnabled: ['id', 'revision', 'enabled'],
} as const;
const evidenceSteps = ['核对本次实际产物与当前要求', '检查证据版本并标出未核实项'];
const idOk = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value);
const hasKey = <T extends object>(dict: T, key: unknown): key is keyof T =>
  typeof key === 'string' && Object.hasOwn(dict, key);

function requestOf(raw: unknown): CollaborationRequest {
  const invalid = (): never => { throw Error('长期协作请求无效，请刷新后重试。'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const record = raw as Record<string, unknown>;
  if (!hasKey(fields, record.op) || !idOk(record.ownerId)) return invalid();
  const keys: string[] = ['op', 'ownerId', ...fields[record.op]];
  if ('sections' in record) {
    if ((record.op !== 'create' && record.op !== 'edit') || !Object.hasOwn(record, 'sections') ||
        !isCollaborationSections(record.sections)) return invalid();
    keys.push('sections');
  }
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) return invalid();
  if ('token' in record && (typeof record.token !== 'string' || !/^[a-f0-9]{64}$/.test(record.token))) return invalid();
  if ('sourceTaskId' in record && (
    !idOk(record.sourceTaskId) || !idOk(record.sourceRunId) || !hasKey(collaborationKinds, record.kind) ||
    typeof record.sourceToken !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceToken)
  ))
    return invalid();
  if ('id' in record && (!idOk(record.id) || typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision) || record.revision < 1))
    return invalid();
  if ('layout' in record && (!hasKey(collaborationLayouts, record.layout) || typeof record.verify !== 'boolean'))
    return invalid();
  if ('enabled' in record && typeof record.enabled !== 'boolean') return invalid();
  return raw as CollaborationRequest;
}

function storedSections(serialized: string) {
  try {
    const value: unknown = JSON.parse(serialized);
    if (isCollaborationSections(value)) return value;
  } catch {
    // Invalid persisted headings cannot be reused as an effective preference.
  }
  return undefined;
}

function sourceKey(taskId: string, runId: string) {
  return JSON.stringify([taskId, runId]);
}

function publicSource({ projectVersion: _, deliveryId: _delivery, ...source }: AuthorizedSource): CollaborationSource {
  return source;
}

function deliveryStamp(source: LiveSource) {
  return source.deliveryId ? digest([source.deliveryId, source.deliveryVersion]) : null;
}

/** Local preferences and seen markers. Every access is rechecked against live source authority. */
export class PersonalCollaborationService {
  private readonly db;
  private readonly now: () => number;

  constructor(private readonly catalog: PiCatalog, private readonly host: CollaborationHost) {
    this.db = catalog.db;
    this.now = host.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_collaboration_preferences(
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        project TEXT NOT NULL,
        project_version TEXT NOT NULL,
        source_matter TEXT NOT NULL,
        source_task TEXT NOT NULL,
        source_session TEXT NOT NULL,
        source_run TEXT NOT NULL,
        revision INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        kind TEXT NOT NULL,
        layout TEXT NOT NULL,
        verify INTEGER NOT NULL,
        read_request TEXT,
        read_matter TEXT,
        read_at INTEGER,
        delivery_stamp TEXT,
        custom_sections TEXT,
        PRIMARY KEY(owner,id),
        UNIQUE(owner,project,kind)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_collaboration_dispatch(
        command TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        preference TEXT NOT NULL,
        revision INTEGER NOT NULL,
        layout TEXT NOT NULL,
        headings TEXT NOT NULL,
        verify INTEGER NOT NULL,
        delegation TEXT NOT NULL,
        matter TEXT NOT NULL,
        task TEXT NOT NULL,
        session TEXT NOT NULL,
        run TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_collaboration_dispatch_owner ON pi_collaboration_dispatch(owner, preference);
      CREATE TRIGGER IF NOT EXISTS pi_collaboration_forget_dispatch AFTER DELETE ON pi_collaboration_preferences
      BEGIN
        DELETE FROM pi_collaboration_dispatch WHERE owner=OLD.owner AND preference=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS pi_collaboration_dispatch_removed AFTER DELETE ON pi_collaboration_dispatch
      BEGIN
        UPDATE pi_collaboration_preferences SET read_request=NULL,read_matter=NULL,read_at=NULL
          WHERE owner=OLD.owner AND id=OLD.preference AND read_request=OLD.delegation;
      END;
      CREATE TABLE IF NOT EXISTS pi_collaboration_seen(
        owner TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        at INTEGER NOT NULL,
        items TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_collaboration_source_generation(
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        PRIMARY KEY(kind,id)
      ) STRICT;
    `);
    const columns = this.db.prepare('PRAGMA table_info(pi_collaboration_preferences)').all();
    if (!columns.some((column) => column.name === 'delivery_stamp'))
      this.db.exec('ALTER TABLE pi_collaboration_preferences ADD COLUMN delivery_stamp TEXT');
    if (!columns.some((column) => column.name === 'custom_sections'))
      this.db.exec('ALTER TABLE pi_collaboration_preferences ADD COLUMN custom_sections TEXT');
  }

  /** Must run before changing LocalReviewStore's authorization, including restoring scope. */
  revokeScope(ownerId: string, scope: { workspace: string } | { sessionId: string }) {
    const project = 'workspace' in scope;
    const key = project ? scope.workspace : scope.sessionId;
    this.catalog.atomic(() => {
      const column = project ? 'project' : 'source_session';
      this.db.prepare(`DELETE FROM pi_collaboration_preferences WHERE owner=? AND ${column}=?`).run(ownerId, key);
      if (!project) this.db.prepare('DELETE FROM pi_collaboration_dispatch WHERE owner=? AND session=?').run(ownerId, key);
      this.db.prepare('UPDATE pi_collaboration_seen SET version=version+1 WHERE owner=?').run(ownerId);
      this.advanceScope(project ? 'project' : 'exclusion', ownerId, key);
    });
  }

  private advanceScope(kind: 'project' | 'exclusion', owner: string, key: string) {
    this.db.prepare(`
      INSERT INTO pi_collaboration_source_generation VALUES(?,?,1)
      ON CONFLICT(kind,id) DO UPDATE SET version=version+1
    `).run(kind, JSON.stringify([owner, key]));
  }

  handle(raw: unknown): CollaborationView {
    const request = requestOf(raw);
    const live = this.host.project(request.ownerId);
    let sources = this.bySource(request.ownerId, live);
    // Retire a source observed missing even when the requested stale mutation then fails.
    const existing = this.catalog.atomic(() => this.preferences(request.ownerId, sources));
    const result = this.catalog.atomic(() => {
      const before = this.view(request.ownerId, live, sources, existing);
      if (request.op === 'read') return before;
      if (request.op === 'markSeen') {
        if (request.token !== before.token) throw Error('事项已变化，请刷新后再标记已查看。');
        this.db.prepare(`
          INSERT INTO pi_collaboration_seen VALUES(?,1,?,?)
          ON CONFLICT(owner) DO UPDATE SET version=version+1, at=excluded.at, items=excluded.items
        `).run(request.ownerId, this.now(), JSON.stringify([...fingerprints(live)]));
      } else if (request.op === 'create') {
        const source = sources.get(sourceKey(request.sourceTaskId, request.sourceRunId));
        if (!source || source.token !== request.sourceToken)
          throw Error('来源已变化，请重新选择可见且已完成的事项。');
        if (existing.some((row) => row.project === source.workspace && row.kind === request.kind))
          throw Error('该项目已有此类范本，请在原范本上修改。');
        this.db.prepare(`
          INSERT INTO pi_collaboration_preferences(
            owner,id,project,project_version,source_matter,source_task,source_session,source_run,
            revision,enabled,kind,layout,verify,delivery_stamp,custom_sections
          ) VALUES(?,?,?,?,?,?,?,?,1,1,?,?,?,?,?)
        `).run(
          request.ownerId, randomUUID(), source.workspace, source.projectVersion, source.matterId,
          source.taskId, source.sessionId, source.runId, request.kind, request.layout, Number(request.verify),
          deliveryStamp(source), request.sections ? JSON.stringify(request.sections) : null,
        );
      } else {
        const row = existing.find((preference) => preference.id === request.id);
        if (!row || row.revision !== request.revision) throw Error('范本已变化，请刷新后重试。');
        if (request.op === 'forget') {
          this.db.prepare('DELETE FROM pi_collaboration_preferences WHERE owner=? AND id=?').run(request.ownerId, row.id);
          // An open creation form, even for another source in this project, cannot reinstate it.
          this.advanceScope('project', request.ownerId, row.project);
          sources = this.bySource(request.ownerId, live);
        } else if (request.op === 'edit') {
          this.db.prepare(`
            UPDATE pi_collaboration_preferences SET layout=?,verify=?,custom_sections=?,revision=revision+1,
              read_request=NULL,read_matter=NULL,read_at=NULL WHERE owner=? AND id=?
          `).run(request.layout, Number(request.verify), request.sections ? JSON.stringify(request.sections) : null,
            request.ownerId, row.id);
        } else {
          this.db.prepare(`
            UPDATE pi_collaboration_preferences SET enabled=?,revision=revision+1,read_request=NULL,read_matter=NULL,read_at=NULL
            WHERE owner=? AND id=?
          `).run(Number(request.enabled), request.ownerId, row.id);
        }
      }
      return this.view(request.ownerId, live, sources, this.preferences(request.ownerId, sources));
    });
    if (request.op !== 'read') this.host.changed();
    return result;
  }

  /** Hint only. Do not mark a template as read until it is actually retrieved. */
  available(ownerId: string, workspace: string, kind: CollaborationKind) {
    if (!this.db.prepare('SELECT 1 FROM pi_collaboration_preferences WHERE owner=? AND project=? AND kind=? AND enabled=1')
      .get(ownerId,workspace,kind)) return false;
    const live = this.host.project(ownerId);
    return this.catalog.atomic(() => this.preferences(ownerId,this.bySource(ownerId,live))
      .some(row=>row.enabled===1 && row.project===workspace && row.kind===kind));
  }
  recall(ownerId: string, turn: CollaborationTurn, raw: Record<string, unknown>): CollaborationRecall {
    if (Object.keys(raw).length !== 1 || !hasKey(collaborationKinds, raw.kind))
      throw Error('范本查询只接受当前任务类型。');
    const kind = raw.kind;
    const { workspace, requestId, matterId } = turn;
    if (!workspace || !idOk(requestId)) return { found: false } as const;
    const live = this.host.project(ownerId);
    const outcome = this.catalog.atomic(() => {
      const sources = this.bySource(ownerId, live);
      const row = this.preferences(ownerId, sources).find(
        (candidate) => candidate.enabled === 1 && candidate.project === workspace && candidate.kind === kind,
      );
      if (!row) return { changed: false, result: { found: false } as const };
      const headings = row.sections ?? collaborationSections[row.layout][row.kind];
      const dispatch = turn.dispatch;
      if (dispatch) {
        const { commandId, taskId, sessionId, runId } = dispatch;
        const target = live.executions?.get(taskId);
        if (!target || !matterId || target.matterId !== matterId || target.workspace !== workspace ||
            target.sessionId !== sessionId || target.currentRunId !== runId || !target.runs.some(run => run.id === runId &&
              run.sessionId === sessionId && run.delegationId === requestId) ||
            !idOk(commandId) || this.catalog.has(commandId, sessionId))
          return { changed: false, result: { found: false } as const };
        // Prepared before send. Never display it until this exact command has a committed Pi entry.
        this.db.prepare(`
          INSERT INTO pi_collaboration_dispatch(
            command,owner,preference,revision,layout,headings,verify,delegation,matter,task,session,run
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(commandId, ownerId, row.id, row.revision, row.layout, JSON.stringify(headings),
          row.verify, requestId, matterId, taskId, sessionId, runId);
      }
      const changed = row.read_request !== requestId || row.read_matter !== (matterId ?? null);
      if (changed) {
        this.db.prepare(`
          UPDATE pi_collaboration_preferences SET read_request=?,read_matter=?,read_at=?
          WHERE owner=? AND id=?
        `).run(requestId, matterId ?? null, this.now(), ownerId, row.id);
      }
      return {
        changed,
        result: {
          found: true as const,
          template: {
            kind: row.kind,
            layout: row.layout,
            sections: headings,
            checks: row.verify === 1 ? evidenceSteps : [],
            sourceMatterId: row.source_matter,
            reason: '用户为同一项目确认了此任务类型的格式偏好。',
          },
        },
      };
    });
    if (outcome.changed) this.host.changed();
    return outcome.result;
  }

  private bySource(ownerId: string, live: CollaborationProjection): Map<string, AuthorizedSource> {
    const generation = this.db.prepare('SELECT version FROM pi_collaboration_source_generation WHERE kind=? AND id=?');
    const cachedGeneration = new Map<string, number>();
    const revision = (kind: string, id: string) => {
      const key = JSON.stringify([kind, id]);
      let value = cachedGeneration.get(key);
      if (value === undefined) {
        value = Number(generation.get(kind, id)?.version ?? 0);
        cachedGeneration.set(key, value);
      }
      return value;
    };
    const eligible = new Map<string, AuthorizedSource>();
    for (const source of live.sources) {
      if (live.projects.get(source.workspace) !== source.projectVersion) continue;
      const project = revision('project', JSON.stringify([ownerId, source.workspace]));
      const excluded = revision('exclusion', JSON.stringify([ownerId, source.sessionId]));
      const session = revision('session', source.sessionId);
      const token = digest([
        ownerId, project, source.taskId, source.runId, source.matterId,
        source.sessionId, session, excluded, source.workspace, source.projectVersion, deliveryStamp(source),
      ]);
      eligible.set(sourceKey(source.taskId, source.runId), { ...source, token });
    }
    return eligible;
  }

  private preferences(ownerId: string, sources: ReadonlyMap<string, AuthorizedSource>): Preference[] {
    const rows = this.db.prepare(
      'SELECT * FROM pi_collaboration_preferences WHERE owner=? ORDER BY rowid DESC',
    ).all(ownerId) as unknown as Preference[];
    return rows.filter((row) => {
      const source = sources.get(sourceKey(row.source_task, row.source_run));
      const custom = row.custom_sections === null ? undefined : storedSections(row.custom_sections);
      if (source?.workspace === row.project && source.projectVersion === row.project_version &&
          source.sessionId === row.source_session && source.matterId === row.source_matter &&
          deliveryStamp(source) === row.delivery_stamp &&
          hasKey(collaborationKinds, row.kind) && hasKey(collaborationLayouts, row.layout) &&
          (row.custom_sections === null || custom !== undefined)) {
        if (custom) row.sections = custom;
        return true;
      }
      this.db.prepare('DELETE FROM pi_collaboration_preferences WHERE owner=? AND id=?').run(ownerId, row.id);
      return false;
    });
  }

  private received(owner: string, live: CollaborationProjection, preferences: readonly Preference[]) {
    const grouped = new Map<string, CollaborationUse[]>();
    if (!preferences.length || !live.executions?.size) return grouped;
    const items = new Map(live.items.map(item => [item.id, item]));
    const byId = new Map(preferences.map(row => [row.id, row]));
    const receipts = this.db.prepare(`
      SELECT d.*, c.created FROM pi_collaboration_dispatch d
      JOIN commands c ON c.id=d.command AND c.sid=d.session AND c.state='consumed'
      JOIN pi_input_receipts r ON r.request_id=d.command AND r.sid=d.session AND r.entry_id<>''
      WHERE d.owner=? ORDER BY c.created DESC, d.rowid DESC
    `).all(owner);
    for (const entry of receipts) {
      const preference = byId.get(String(entry.preference));
      const target = live.executions.get(String(entry.task));
      const item = items.get(String(entry.matter));
      if (!preference || !target || !item || !hasKey(collaborationLayouts, entry.layout) ||
          target.workspace !== preference.project || target.sessionId !== entry.session || target.matterId !== item.id ||
          !target.runs.some(run => run.id === entry.run && run.sessionId === entry.session &&
            run.delegationId === entry.delegation)) continue;
      const defaults = collaborationSections[entry.layout][preference.kind];
      const headings = JSON.stringify(defaults) === entry.headings ? defaults : storedSections(String(entry.headings));
      if (!headings) continue;
      const uses = grouped.get(preference.id) ?? [];
      uses.push({
        matterId: item.id, matterTitle: item.title, executionTitle: target.title,
        runId: String(entry.run), at: Number(entry.created), revision: Number(entry.revision),
        layout: entry.layout, sections: headings, verify: entry.verify === 1,
      });
      grouped.set(preference.id, uses);
    }
    return grouped;
  }

  private view(
    ownerId: string,
    live: CollaborationProjection,
    sources: ReadonlyMap<string, AuthorizedSource>,
    preferences: readonly Preference[],
  ): CollaborationView {
    const seen = this.db.prepare('SELECT version,at,items FROM pi_collaboration_seen WHERE owner=?').get(ownerId);
    const items = live.items;
    const received = this.received(ownerId, live, preferences);
    const signatures = fingerprints(live);
    const changes = seen ? changesSince(live, signatures, String(seen.items)) : [];
    return {
      lastSeen: seen ? Number(seen.at) : null,
      token: digest([ownerId, seen?.version, [...signatures]]),
      changes,
      sources: [...sources.values()].slice(0, 80).map(publicSource),
      templates: preferences.map((row): CollaborationTemplate => ({
        id: row.id,
        revision: row.revision,
        kind: row.kind,
        layout: row.layout,
        ...(row.sections && { sections: row.sections }),
        verify: row.verify === 1,
        enabled: row.enabled === 1,
        uses: received.get(row.id) ?? [],
        source: publicSource(sources.get(sourceKey(row.source_task, row.source_run))!),
        ...(row.read_at !== null && (!row.read_matter || items.some(item => item.id === row.read_matter)) && {
          lastRead: {
            at: row.read_at,
            ...(row.read_matter && { matterId: row.read_matter }),
          },
        }),
      })),
    };
  }
}
