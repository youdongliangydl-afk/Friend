import type { DatabaseSync } from 'node:sqlite';
import { buildLocalProgress } from './local-progress';
import type { PersonalBoardItem } from './personal-board-contract';
import type { CollaborationProjection } from './personal-collaboration-service';
import type { Snapshot } from './shared';

type Scope = { projects: readonly string[]; excluded: readonly string[] };

/** Source identities come from the owner-authorized board and the existing execution/run chain. */
export function collaborationProjection(
  snapshot: Pick<Snapshot, 'sessions' | 'tasks' | 'assistantId'>,
  items: readonly PersonalBoardItem[],
  scope: Scope,
  projectVersion: (path: string) => string | undefined,
  participationCurrent?: (taskId: string) => boolean,
): CollaborationProjection {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]));
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const allowed = new Set(scope.projects);
  const identities = new Map<string, string | undefined>();
  const deliveryStates = new Map<string, Map<string, unknown>>();
  const projects = new Map<string, string>();
  const sources: CollaborationProjection['sources'][number][] = [];
  for (const row of buildLocalProgress(snapshot, scope)) {
    if (row.relation !== 'managed' || !row.taskId) continue;
    const task = tasks.get(row.taskId);
    const session = sessions.get(row.sessionId);
    if (!task || !session) continue;
    const item = itemsById.get(task.matterId);
    if (!item) continue;
    const delivery = task.deliveryProgress;
    if (delivery) {
      let states = deliveryStates.get(item.id);
      if (!states) deliveryStates.set(item.id, states = new Map());
      states.set(delivery.id, {
        version: delivery.version,
        required: delivery.required,
        priority: delivery.priority,
        excluded: delivery.excluded,
        roles: delivery.roles.map(({ role, state }) => [role, state]),
        label: delivery.label,
        verified: delivery.verified,
      });
    }
    if (session.temporary !== false || !allowed.has(task.workspace) ||
        task.needsVerification || task.reviewInterrupted ||
        (task.projectParticipation && participationCurrent && !participationCurrent(task.id))) continue;
    // Paired deliveries only admit the current independently verified revision.
    // Historical, retained or partially staged files cannot seed a preference for this version.
    if ((task.deliveryScoped || delivery) && (
      task.status !== 'done' || row.statusLabel !== '已完成' || !delivery?.verified ||
      !task.currentRunId || !delivery.report?.some((file) => file.version === delivery.version)
    )) continue;
    if (!identities.has(task.workspace)) identities.set(task.workspace, projectVersion(task.workspace));
    const version = identities.get(task.workspace);
    if (!version) continue;
    projects.set(task.workspace, version);
    const runIds = task.runs.map((run) => run.id);
    if (runIds.some((id) => !id) || new Set(runIds).size !== runIds.length) continue;
    for (const run of task.runs) {
      if (run.status !== 'done' || run.sessionId !== row.sessionId ||
          (delivery && run.id !== task.currentRunId)) continue;
      sources.push({
        taskId: task.id,
        sessionId: session.id,
        runId: run.id,
        matterId: item.id,
        matterTitle: item.title,
        executionTitle: row.title,
        role: row.owner,
        workspace: task.workspace,
        at: run.at,
        projectVersion: version,
        ...(delivery && { deliveryId: delivery.id, deliveryVersion: delivery.version }),
      });
    }
  }
  sources.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return {
    items, sources, projects,
    deliveryStates: new Map([...deliveryStates].map(([id, states]) => [id, [...states].sort(([a], [b]) => a.localeCompare(b))])),
  };
}

/** Persist source retirement in the same commit that changes the source, even while the board is closed. */
export function installCollaborationSourceRetirement(db: DatabaseSync) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_session_removed AFTER DELETE ON sessions
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_session=OLD.id OR owner=OLD.id;
      DELETE FROM pi_collaboration_seen WHERE owner=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_session_changed AFTER INSERT ON sessions
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_session=NEW.id AND (
        json_extract(NEW.data,'$.kind') IS NOT 'task'
        OR json_extract(NEW.data,'$.taskId') IS NOT source_task
        OR json_extract(NEW.data,'$.workspace') IS NOT project
        OR COALESCE(json_extract(NEW.data,'$.temporary'),1) <> 0
        OR json_extract(NEW.data,'$.archived') = 1
        OR json_extract(NEW.data,'$.takeover') = 1
        OR json_extract(NEW.data,'$.managed') = 0
        OR json_extract(NEW.data,'$.parentId') IS NOT NULL
        OR json_extract(NEW.data,'$.delegationRoot') IS NOT NULL
      );
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_assignment_removed AFTER DELETE ON assignments
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_task=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_assignment_changed AFTER INSERT ON assignments
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_task=NEW.id AND (
        json_extract(NEW.data,'$.workspace') IS NOT project
        OR json_extract(NEW.data,'$.matterId') IS NOT source_matter
        OR json_extract(NEW.data,'$.sessionId') IS NOT source_session
        OR json_extract(NEW.data,'$.status') = 'cancelled'
        OR json_extract(NEW.data,'$.takeover') = 1
        OR NOT EXISTS (
          SELECT 1 FROM json_each(NEW.data,'$.runs') AS run
          WHERE json_extract(run.value,'$.id') = source_run
            AND json_extract(run.value,'$.sessionId') = source_session
            AND json_extract(run.value,'$.status') = 'done'
        )
      );
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_selection_taken_over AFTER INSERT ON sessions
    WHEN json_extract(NEW.data,'$.archived') = 1 OR json_extract(NEW.data,'$.takeover') = 1
    BEGIN
      INSERT INTO pi_collaboration_source_generation VALUES('session',NEW.id,1)
      ON CONFLICT(kind,id) DO UPDATE SET version=version+1;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_selection_session_removed AFTER DELETE ON sessions
    BEGIN
      INSERT INTO pi_collaboration_source_generation VALUES('session',OLD.id,1)
      ON CONFLICT(kind,id) DO UPDATE SET version=version+1;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_selection_withdrawn AFTER INSERT ON assignments
    WHEN json_extract(NEW.data,'$.projectParticipation.withdrawn') = 1
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_task=NEW.id;
      INSERT INTO pi_collaboration_source_generation VALUES('session',json_extract(NEW.data,'$.sessionId'),1)
      ON CONFLICT(kind,id) DO UPDATE SET version=version+1;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_matter_removed AFTER DELETE ON pi_matters
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_matter=OLD.id AND owner=OLD.owner;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_collaboration_matter_changed AFTER UPDATE OF data ON pi_matters
    WHEN json_extract(OLD.data,'$.projects') IS NOT json_extract(NEW.data,'$.projects')
    BEGIN
      DELETE FROM pi_collaboration_preferences WHERE source_matter=NEW.id AND owner=NEW.owner
      AND NOT EXISTS (SELECT 1 FROM json_each(NEW.data,'$.projects') WHERE value=project);
    END;
  `);
}
