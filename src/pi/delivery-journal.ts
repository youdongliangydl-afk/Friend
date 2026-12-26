import type { DatabaseSync } from 'node:sqlite';
import type { Mode } from './shared';
import type { DeliveryChange, DeliveryPlan } from './delivery-change';
import type {
  ArchivedDeliveryFile, DeliveryActor, DeliveryVersion, IndependentDeliveryCheck,
} from './delivery-evidence';

export type DeliveryRole = 'build' | 'check';
export type SyncState = 'pending' | 'sent' | 'received' | 'adopted' | 'verified' | 'unknown' | 'failed' | 'suspended';
export type DeliveryExecutionState = 'running' | 'waiting' | 'review' | 'awaiting-delivery' | 'done' |
  'failed' | 'interrupted' | 'stopped';

export interface DeliveryMember {
  taskId: string;
  sessionId: string;
  role: DeliveryRole;
  authority: number;
  runId?: string;
  commandId: string;
  state: SyncState;
  attempts: number;
  entryId?: string;
  plan?: string;
  correction?: string;
  issue?: string;
  /** Set only for a check requested *after* the producer published this exact candidate. */
  candidateKey?: string;
}

export interface DeliverySource {
  requestId: string;
  sessionId: string;
  entryId: string;
  mode: Mode | 'panel';
  at: number;
  kind: DeliveryChange['kind'] | 'initial' | 'decision';
  text: string;
  order?: number;
}

export interface ScopedFile {
  path: string;
  items: string[];
}

export interface DeliveryRevision extends DeliveryPlan {
  id: string;
  owner: string;
  matter: string;
  delegationId: string;
  version: number;
  original: string[];
  source: DeliverySource;
  requirement: string;
  initialGoal?: string;
  /** Bound to the user's request, not to the worker's self-reported testing. */
  requiresProjectTests?: boolean;
  members: DeliveryMember[];
  updated: number;
  hold?: { id: string; paths: string[]; reason: string };
  resolution?: string;
  /** A decision to preserve existing work is not a grant to overwrite its source files. */
  lockedPaths?: string[];
  archived: ArchivedDeliveryFile[];
  partial?: ArchivedDeliveryFile[];
  retained: ArchivedDeliveryFile[];
  staged: ScopedFile[];
  candidate?: { version: DeliveryVersion; producer: DeliveryActor };
  check?: IndependentDeliveryCheck;
  issues: string[];
  repairs: number;
  /** One continuation per role and version, independent of content repair attempts. */
  recovered?: DeliveryRole[];
  stopped?: string;
}

/** Only the current owner can get this projection. It never contains messages from sibling sessions. */
export interface DeliveryProgress {
  id: string;
  version: number;
  required: string[];
  priority: string[];
  excluded: string[];
  label: string;
  initialGoal: string;
  roles: {
    role: DeliveryRole;
    state: SyncState;
    plan?: string;
    issue?: string;
    execution?: { state: DeliveryExecutionState; reason?: string };
  }[];
  issues: string[];
  retained: string[];
  partial?: { path:string; sessionId:string; version:string }[];
  preserved?: { path:string; sessionId:string; version:string }[];
  verified?: { files:number; pages:number; footers:number[]; tests:number };
  changes: { version: number; at: number; text: string }[];
  report?: { version: number; taskId: string; sessionId: string; path: string; fileVersion: string }[];
}

export function describePlan(plan: DeliveryPlan) {
  return [
    '本次交付和验收 ' + plan.required.join('、'),
    plan.priority.length && '优先交付 ' + plan.priority.join('、') + '，其余仍需验收',
    plan.excluded.length && '本次不交付 ' + plan.excluded.join('、') + '，保留已有工作',
  ].filter(Boolean).join('。') + '。';
}

export function describePhase(row: DeliveryRevision, roles: DeliveryProgress['roles'], verified: boolean) {
  if (row.stopped) return row.stopped;
  if (row.members.some((m) => m.state === 'suspended')) return '已暂停相关分工';
  if (row.hold) return '有共用改动需要你决定';
  if (row.members.some((m) => m.state === 'unknown')) return '投递结果待核对';
  if (row.members.some((m) => m.state === 'failed')) return '分工未能同步';
  const states = new Set(roles.map((role) => role.execution?.state));
  const running = states.has('running');
  const failed = states.has('failed');
  const interrupted = states.has('interrupted');
  if (failed || interrupted || states.has('stopped')) {
    if (running) return '有分工受阻，其余分工继续';
    if (states.has('waiting') || states.has('review') || states.has('awaiting-delivery')) return '等待助理处理';
    if (failed) return '执行失败';
    return interrupted ? '执行中断' : '已停止';
  }
  if (row.issues.length) return '需补做或重新核验';
  if (verified) return '已按本版要求核验';
  if (row.members.some((m) => !['adopted', 'verified'].includes(m.state))) return '等待分工确认';
  if (states.has('waiting')) return '等待继续';
  if (row.candidate) return roles.some(({ role, execution }) => role === 'check' && execution?.state === 'running')
    ? '独立核验中' : '待核验';
  if (!running) return '等待开发提交';
  if (row.repairs) return '修复中';
  if (row.source.kind === 'rework') return '修订中';
  return row.version > 1 ? '已同步，等待交付' : '执行中';
}

/**
 * Facts are attached to the existing matter, assignment and Pi entry. One row per requirement
 * revision. New versions never replace earlier results. Commands in PiCatalog are the outbox
 * admission authority, so a restart must reconcile those rows before attempting any dispatch.
 */
export class DeliveryJournal {
  private readonly latest = new Map<string, DeliveryRevision>();
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_delivery_revisions(
      delivery_id TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL, matter TEXT NOT NULL,
      source_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (delivery_id,revision),
      UNIQUE (owner,source_id,delivery_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_delivery_by_owner ON pi_delivery_revisions(owner,matter);
    CREATE TABLE IF NOT EXISTS pi_delivery_commands(
      request_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, sid TEXT NOT NULL, task_id TEXT NOT NULL,
      authority INTEGER NOT NULL, received_at INTEGER NOT NULL
    ) STRICT;`);
    for (const saved of db.prepare(`SELECT data FROM pi_delivery_revisions AS r WHERE revision=(
      SELECT max(revision) FROM pi_delivery_revisions WHERE delivery_id=r.delivery_id)`).all()) {
      const row = JSON.parse(String(saved.data)) as DeliveryRevision;
      this.latest.set(row.id, row);
    }
  }
  discardRollback(id: string) {
    if (!this.db.prepare('SELECT 1 FROM pi_delivery_revisions WHERE delivery_id=?').get(id)) this.latest.delete(id);
  }
  get(id?: string) { return id ? this.latest.get(id) : undefined; }
  current() { return this.latest.values(); }
  seen(id: string, source: string) {
    return !!this.db.prepare('SELECT 1 FROM pi_delivery_revisions WHERE delivery_id=? AND source_id=?').get(id, source);
  }
  expect(id: string, sessionId: string, taskId: string, authority: number, requestId: string, at: number) {
    this.db.prepare('INSERT INTO pi_delivery_commands VALUES(?,?,?,?,?,?)')
      .run(requestId, id, sessionId, taskId, authority, at);
  }
  direct(id: string, sessionId: string, taskId: string, requestId: string) {
    return this.db.prepare(`SELECT authority FROM pi_delivery_commands
      WHERE request_id=? AND delivery_id=? AND sid=? AND task_id=?`).get(requestId,id,sessionId,taskId);
  }
  forgetCommand(requestId: string, sessionId: string) {
    this.db.prepare('DELETE FROM pi_delivery_commands WHERE request_id=? AND sid=?').run(requestId,sessionId);
  }
  receipt(id: string, session: string) {
    return this.db.prepare(`SELECT entry_id AS entryId,mode FROM pi_input_receipts
      WHERE request_id=? AND sid=?`).get(id,session);
  }
  order(id: string) {
    return Number(this.db.prepare('SELECT rowid AS ordinal FROM commands WHERE id=?').get(id)?.ordinal ?? 0);
  }
  pendingInputs(deliveryId: string) {
    return this.db.prepare(`SELECT d.request_id AS id, d.task_id AS task, d.sid AS sid,
      c.rowid AS ordinal, d.authority AS authority, r.entry_id AS entryId,r.mode AS mode
      FROM pi_delivery_commands d JOIN commands c ON c.id=d.request_id AND c.sid=d.sid
      LEFT JOIN pi_input_receipts r ON r.request_id=d.request_id AND r.sid=d.sid
      WHERE d.delivery_id=? ORDER BY c.rowid`).all(deliveryId);
  }
  commandState(requestId: string, sessionId: string) {
    return this.db.prepare('SELECT state FROM commands WHERE id=? AND sid=?').get(requestId,sessionId)?.state;
  }
  save(row: DeliveryRevision) {
    const previous = this.latest.get(row.id);
    if (previous && (row.owner !== previous.owner || row.matter !== previous.matter ||
        (row !== previous && row.version !== previous.version + 1)))
      throw Error('交付要求已变化，请重新核对本版。');
    this.db.prepare(`INSERT INTO pi_delivery_revisions VALUES(?,?,?,?,?,?)
      ON CONFLICT(delivery_id,revision) DO UPDATE SET data=excluded.data
      WHERE source_id=excluded.source_id AND owner=excluded.owner AND matter=excluded.matter`)
      .run(row.id, row.version, row.owner, row.matter, row.source.requestId, JSON.stringify(row));
    this.latest.set(row.id,row);
  }
  history(row: DeliveryRevision) {
    return this.db.prepare(`SELECT revision, json_extract(data,'$.source.at') AS at,
      json_extract(data,'$.source.text') AS text, json_extract(data,'$.archived') AS archived
      FROM pi_delivery_revisions WHERE delivery_id=? AND owner=? AND matter=?
      ORDER BY revision DESC LIMIT 20`).all(row.id, row.owner, row.matter).map((fact) => ({
        version: Number(fact.revision), at: Number(fact.at), text: String(fact.text),
        archived: JSON.parse(String(fact.archived)) as ArchivedDeliveryFile[],
      }));
  }
  clear(owner: string) {
    this.db.prepare(`DELETE FROM pi_delivery_commands WHERE delivery_id IN
      (SELECT delivery_id FROM pi_delivery_revisions WHERE owner=?)`).run(owner);
    this.db.prepare('DELETE FROM pi_delivery_revisions WHERE owner=?').run(owner);
    for (const [key, row] of this.latest) if (row.owner === owner) this.latest.delete(key);
  }
}
