import type { PiCatalog, StoredSession } from './catalog';
import type { Assignment } from './manager';
import type { PersonalDeliveryReport } from './personal-delivery';
import type { MatterRecord } from './shared';

export type LegacyMatterRow = { id: string; owner: string; data: string };
type MatterTimestamp = { id: string; at: number; created: number };
type ReportMember = { matterId: string; taskId: string };

export function legacyMatterInventory(catalog: PiCatalog, owner: string, assignments: readonly Assignment[],
                                      reports: readonly PersonalDeliveryReport[]) {
  const { db, sessions } = catalog;
  const matterOwners = new Map(db.prepare('SELECT id,owner FROM pi_matters').all().map(row => [row.id, row.owner]));
  const matters = db.prepare('SELECT id,owner,data FROM pi_matters WHERE owner=?').all(owner) as LegacyMatterRow[];
  const onlyOwner = [...sessions.values()].filter(s => s.kind === 'assistant').length === 1;
  const requestOwner = db.prepare('SELECT sid FROM commands WHERE id=?');
  const tasks: Assignment[] = [];
  const byId = new Map<string, MatterTimestamp>();
  // Deletion and export use the same creation boundary. A later edit or
  // receipt must not move an old matter into the selected period.
  const update = (id: string, at: number, created?: number) => {
    const prior = byId.get(id);
    const timestamp = Number.isFinite(at) ? at : 0;
    const start = created !== undefined && Number.isFinite(created) ? created : timestamp;
    byId.set(id, {
      id, at: Math.max(prior?.at ?? 0, timestamp),
      created: prior ? Math.min(prior.created, start) : start,
    });
  };

  for (const row of matters) {
    const matter = JSON.parse(row.data) as MatterRecord;
    update(row.id, matter.updated ?? matter.created, matter.created);
  }
  for (const task of assignments) {
    const request = task.creationDelegationId ?? task.delegationId;
    const sid = requestOwner.get(request)?.sid;
    const author = typeof sid === 'string' && sessions.get(sid)?.kind === 'assistant' ? sid : undefined;
    const claims = [matterOwners.get(task.matterId), task.projectParticipation?.ownerId,
      task.adoptionAccess?.ownerId, task.temporaryOrigin?.ownerId, author].filter(Boolean);
    const work = sessions.get(task.sessionId);
    const linked = work && work.workspace === task.workspace && (work.taskId === task.id ||
      (!work.taskId && work.detachedAssignment && task.status === 'cancelled'));
    if (claims.length ? !claims.every(id => id === owner) : !onlyOwner || !linked) continue;
    tasks.push(task);
    update(task.matterId, task.updated ?? task.created, task.created);
  }
  for (const report of reports) {
    for (const { matterId } of [...report.items, ...report.unstarted ?? []]) {
      const explicitOwner = matterOwners.get(matterId);
      if (typeof matterId === 'string' && matterId && (!explicitOwner || explicitOwner === owner)) update(matterId, report.at);
    }
  }
  const inventory = [...byId.values()];
  const selected = new Set(tasks.map(task => task.id));
  const disputed = new Set(assignments.filter(task => !selected.has(task.id) && byId.has(task.matterId))
    .map(task => task.matterId));
  return { inventory, matters, tasks, disputed };
}

export function releasedWorkSession(session: StoredSession, privateHistory: boolean): StoredSession {
  return {
    ...session,
    kind: 'chat',
    agentMode: session.agentMode === 'create' ? 'standard' : session.agentMode,
    detachedAssignment: true,
    privateAssignmentHistory: session.privateAssignmentHistory || (privateHistory ? true : undefined),
    taskId: undefined,
    takeover: undefined,
    quota: undefined,
    quotaScope: undefined,
    permission: 'ask',
  };
}

export function legacyDeletion(catalog: PiCatalog, owner: string, owned: ReturnType<typeof legacyMatterInventory>,
                               matterIds: readonly string[], full: boolean) {
  const { db } = catalog;
  const known = new Set(owned.inventory.map(({ id }) => id));
  // A preceding conversation deletion in this transaction may already have removed a report-only ID.
  const matters = full ? known : new Set(matterIds);
  const records = owned.tasks.filter(t => matters.has(t.matterId));
  const documents = owned.matters.filter(m => matters.has(m.id));
  const tasks = JSON.stringify(records.map(task => task.id));
  const selected = JSON.stringify([...matters]);
  const requests = new Set<string>();
  const associated = (task: Assignment) => [task.delegationId, task.creationDelegationId, ...task.runs.map(run => run.delegationId)];
  const retained = new Set(owned.tasks.filter(t => !matters.has(t.matterId)).flatMap(associated));
  for (const request of records.flatMap(associated)) if (request && !retained.has(request)) requests.add(request);
  for (const row of db.prepare(`SELECT id AS request FROM pi_project_requests WHERE owner=? AND
    (json_extract(data,'$.matterId') IN (SELECT value FROM json_each(?)) OR
     json_extract(data,'$.referenceMatterId') IN (SELECT value FROM json_each(?)))
    UNION SELECT request_id AS request FROM pi_matter_inputs WHERE owner=? AND matter_id IN (SELECT value FROM json_each(?))
    UNION SELECT requestId AS request FROM mac_request_links WHERE ownerId=? AND matterId IN (SELECT value FROM json_each(?))
    UNION SELECT requestId AS request FROM mac_foreground_activity WHERE owner=? AND matterId IN (SELECT value FROM json_each(?))`)
    .all(owner, selected, selected, owner, selected, owner, selected, owner, selected)) {
    if (typeof row.request === 'string') requests.add(row.request);
  }
  const clarification = db.prepare('SELECT data FROM pi_project_clarifications WHERE owner=?').get(owner);
  let uncertainClarification = false;
  if (clarification) {
    const question = JSON.parse(String(clarification.data)) as import('./project-target').ProjectClarification;
    if (full || requests.has(question.requestId)) {
      uncertainClarification = !!question.receipt;
      requests.add(question.followupId);
    }
  }
  return { owner, full, matters, records, documents, tasks, selected, requests, uncertainClarification,
    disputed: [...matters].some(id => owned.disputed.has(id)) };
}

type LegacyDeletion = ReturnType<typeof legacyDeletion>;

export function pendingLegacyEffects(catalog: PiCatalog, scope: LegacyDeletion): boolean {
  const { db } = catalog;
  const { owner, full, selected, tasks, requests, uncertainClarification } = scope;
  const all = Number(full);
  const requestIds = JSON.stringify([...requests]);
  if (uncertainClarification || db.prepare(`SELECT 1 FROM pi_project_requests WHERE owner=? AND status='committing'
    AND (? OR id IN (SELECT value FROM json_each(?))) LIMIT 1`).get(owner, all, requestIds)) return true;
  if (db.prepare(`SELECT 1 FROM mac_receipts WHERE owner=? AND status IN ('pending','uncertain')
    AND (? OR request IN (SELECT value FROM json_each(?))) LIMIT 1`).get(owner, all, requestIds)) return true;
  if (db.prepare(`SELECT 1 FROM mac_foreground_activity WHERE owner=? AND state IN ('preparing','active','waiting')
    AND (? OR matterId IN (SELECT value FROM json_each(?)) OR taskId IN (SELECT value FROM json_each(?))) LIMIT 1`)
    .get(owner, all, selected, tasks)) return true;
  if (db.prepare(`SELECT 1 FROM mac_delivery_drafts AS d WHERE d.ownerId=?
    AND (? OR d.matterId IN (SELECT value FROM json_each(?)) OR d.taskId IN (SELECT value FROM json_each(?)))
    AND (d.state IN ('review','sending','unknown') OR (d.state='sent' AND NOT EXISTS (
      SELECT 1 FROM mac_simulated_inbox i WHERE i.ownerId=d.ownerId AND i.id=d.id
        AND i.content=d.content AND i.version=d.version AND i.received=d.receiptAt))) LIMIT 1`)
    .get(owner, all, selected, tasks)) return true;
  if (db.prepare(`SELECT 1 FROM pi_delivery_revisions r,json_each(r.data,'$.members') AS m
    WHERE r.owner=? AND (? OR r.matter IN (SELECT value FROM json_each(?)))
    AND r.revision=(SELECT max(v.revision) FROM pi_delivery_revisions v WHERE v.delivery_id=r.delivery_id)
    AND json_extract(m.value,'$.state') IN ('sent','unknown') LIMIT 1`).get(owner, all, selected)) return true;
  if (db.prepare(`SELECT 1 FROM pi_review_steps WHERE owner=? AND state IN ('checking','waiting')
    AND (? OR task_id IN (SELECT value FROM json_each(?))) LIMIT 1`).get(owner, all, tasks)) return true;
  return full && !!db.prepare(`SELECT 1 FROM doro_secretary,json_each(data,'$.items') AS i
    WHERE owner=? AND json_extract(i.value,'$.delivery') IN ('sending','uncertain') LIMIT 1`).get(owner);
}

/** The caller owns the catalog transaction. Work transcript, archived file versions and project data remain readable under Work's own rules. */
export function deleteLegacyRows(catalog: PiCatalog, scope: LegacyDeletion) {
  const { db } = catalog;
  const { owner, full, matters, selected, tasks, records, requests } = scope;
  const all = Number(full);
  const requestIds = JSON.stringify([...requests]);
  const knownTasks = new Set(records.map(task => task.id));
  const removed = (item: ReportMember) => matters.has(item.matterId) || knownTasks.has(item.taskId);
  if (full) db.prepare('DELETE FROM pi_personal_delivery_reports WHERE owner=?').run(owner);
  else {
    const drop = db.prepare('DELETE FROM pi_personal_delivery_reports WHERE owner=? AND delegation=?');
    const save = db.prepare('UPDATE pi_personal_delivery_reports SET data=? WHERE owner=? AND delegation=?');
    for (const row of db.prepare('SELECT delegation,data FROM pi_personal_delivery_reports WHERE owner=?').all(owner)) {
      const report = JSON.parse(String(row.data)) as PersonalDeliveryReport;
      const items = report.items.filter(item => !removed(item));
      const unstarted = report.unstarted?.filter(item => !removed(item));
      if (items.length === report.items.length && unstarted?.length === report.unstarted?.length) continue;
      if (!items.length && !unstarted?.length) drop.run(owner, row.delegation);
      else save.run(JSON.stringify({ ...report, items, unstarted, verification: undefined }), owner, row.delegation);
    }
  }

  const workTracking = [
    ['pi_matter_inputs', 'matter_id'], ['pi_matters', 'id'], ['pi_personal_revisions', 'matter'],
    ['pi_matter_control', 'matter'], ['pi_matter_control_requests', 'matter'],
    ['pi_personal_followups', "json_extract(data,'$.matterId')"], ['pi_delivery_revisions', 'matter'],
  ];
  db.prepare(`DELETE FROM pi_delivery_commands WHERE delivery_id IN (SELECT delivery_id FROM pi_delivery_revisions
    WHERE owner=? AND (? OR matter IN (SELECT value FROM json_each(?))))`).run(owner, all, selected);
  for (const [table, column] of workTracking) db.prepare(`DELETE FROM ${table} WHERE owner=?
    AND (? OR ${column} IN (SELECT value FROM json_each(?)))`).run(owner, all, selected);
  db.prepare(`DELETE FROM assignments WHERE id IN (SELECT value FROM json_each(?))`).run(tasks);
  db.prepare(`DELETE FROM pi_project_requests WHERE owner=? AND
    (? OR id IN (SELECT value FROM json_each(?)))`).run(owner, all, requestIds);
  db.prepare(`DELETE FROM pi_project_clarifications WHERE owner=? AND
    (? OR json_extract(data,'$.requestId') IN (SELECT value FROM json_each(?)))`).run(owner, all, requestIds);
  db.prepare(`DELETE FROM pi_activity_summary WHERE owner=?`).run(owner);
  db.prepare(`DELETE FROM pi_doro_triggers WHERE owner=? AND
    (? OR task IN (SELECT value FROM json_each(?)))`).run(owner, all, tasks);

  db.prepare(`DELETE FROM mac_simulated_inbox WHERE ownerId=? AND (? OR id IN (
    SELECT id FROM mac_delivery_drafts WHERE ownerId=? AND
    (matterId IN (SELECT value FROM json_each(?)) OR taskId IN (SELECT value FROM json_each(?)))))`)
    .run(owner, all, owner, selected, tasks);
  for (const [table, column] of [['mac_delivery_drafts','ownerId'],['mac_request_links','ownerId'],['mac_foreground_activity','owner']])
    db.prepare(`DELETE FROM ${table} WHERE ${column}=? AND (? OR matterId IN (SELECT value FROM json_each(?))
      OR taskId IN (SELECT value FROM json_each(?)))`).run(owner, all, selected, tasks);
  db.prepare(`DELETE FROM mac_receipts WHERE owner=? AND
    (? OR request IN (SELECT value FROM json_each(?)))`).run(owner, all, requestIds);

  db.prepare(`DELETE FROM pi_review_attempts WHERE step_id IN (SELECT step_id FROM pi_review_steps
    WHERE owner=? AND (? OR task_id IN (SELECT value FROM json_each(?))))`).run(owner, all, tasks);
  db.prepare(`DELETE FROM pi_review_usage AS u WHERE EXISTS (SELECT 1 FROM pi_review_usage_bindings b
    WHERE b.owner=? AND b.sid=u.sid AND b.request_id=u.request_id AND
    (? OR b.task_id IN (SELECT value FROM json_each(?)) OR b.delegation_id IN (SELECT value FROM json_each(?))))`)
    .run(owner, all, tasks, requestIds);
  db.prepare(`DELETE FROM pi_review_usage_bindings WHERE owner=? AND
    (? OR task_id IN (SELECT value FROM json_each(?)) OR delegation_id IN (SELECT value FROM json_each(?)))`)
    .run(owner, all, tasks, requestIds);
  db.prepare(`DELETE FROM pi_review_accounts WHERE owner=? AND
    (? OR delegation_id IN (SELECT value FROM json_each(?)))`).run(owner, all, requestIds);
  for (const table of ['pi_run_waits', 'pi_run_children']) db.prepare(`DELETE FROM ${table} WHERE task_id IN (
    SELECT task_id FROM pi_run_heads WHERE owner=? AND (? OR task_id IN (SELECT value FROM json_each(?))))`)
    .run(owner, all, tasks);
  for (const table of ['pi_review_steps', 'pi_run_progress', 'pi_run_heads']) db.prepare(`DELETE FROM ${table}
    WHERE owner=? AND (? OR task_id IN (SELECT value FROM json_each(?)))`).run(owner, all, tasks);
  db.prepare(`DELETE FROM pi_durable_materials WHERE sid=? AND
    (? OR request_id IN (SELECT value FROM json_each(?)))`).run(owner, all, requestIds);
}
