import type { DatabaseSync } from 'node:sqlite';
import { basename } from 'node:path';
import type { Goal, PortableFile, PortableMatter, Preparation } from './companion-contract';
import { isArchivedDeliveryVersion } from './delivery-document';
import { readArchivedDelivery } from './delivery-evidence';
import type { PersonalDeliveryReport } from './personal-delivery';
import { storedDeliveryBody } from './personal-delivery-body';
import type { MatterRecord, Task } from './shared';
import type { ForbiddenTopicRule, TextNote } from './text-memory-types';
import { invalidBackup, itemId, record, rows, textValue, timestamp, type Redact } from './companion-data-format';

export interface LegacyData {
  matters: MatterRecord[];
  tasks: Task[];
  reports: PersonalDeliveryReport[];
}

// A frozen receipt can refer to an older version of the same path. Never
// substitute a later workspace file or a snapshot from another session.
function portableFile(db: DatabaseSync, file: Task['files'][number], session: string, redact: Redact): PortableFile {
  const name = redact(basename(file.path));
  const result: PortableFile = {name, at: file.at};
  if (file.sessionId !== session || !isArchivedDeliveryVersion(file.version)) return result;
  result.version = file.version;
  if (!/\.(?:txt|text|md|markdown|csv|tsv|json|jsonl|html|xml|ya?ml)$/i.test(name)) return result;
  const saved = readArchivedDelivery(db, session, file.version);
  if (saved?.path === file.path && saved.bytes.length <= 1024 * 1024) {
    try {
      const value = new TextDecoder('utf-8', {fatal: true}).decode(saved.bytes);
      if (!value.includes('\0')) result.body = redact(value);
    } catch {
      // A binary file remains identifiable without including its bytes.
    }
  }
  return result;
}

export function projectMatters(db: DatabaseSync, owner: string, legacy: LegacyData, redact: Redact): PortableMatter[] {
  const matters = new Map<string, PortableMatter>();
  for (const item of legacy.matters) {
    matters.set(item.id, {
      id: item.id, title: redact(item.title), goal: redact(item.goal),
      created: item.created, updated: item.updated, status: item.status,
      tasks: [], reports: [],
    });
  }
  for (const task of legacy.tasks) {
    const id = task.matterId || task.id;
    let item = matters.get(id);
    if (!item) {
      item = {
        id, title: redact(task.topic || task.title), goal: redact(task.goal),
        created: task.created, updated: task.updated, tasks: [], reports: [],
      };
      matters.set(id, item);
    }
    item.created = Math.min(item.created, task.created);
    item.updated = Math.max(item.updated, task.updated);
    item.tasks.push({
      id: task.id, title: redact(task.title), goal: redact(task.goal), summary: redact(task.summary),
      status: task.status, created: task.created, updated: task.updated,
      runs: task.runs.map(run => ({
        id: run.id, at: run.at, status: redact(run.status), summary: redact(run.summary),
      })),
      files: task.files.map(file => portableFile(db, file, task.sessionId, redact)),
    });
  }
  for (const report of legacy.reports) {
    for (const result of report.items) {
      let item = matters.get(result.matterId);
      if (!item) {
        item = {
          id: result.matterId, title: redact(result.title), goal: '',
          created: report.at, updated: report.at, tasks: [], reports: [],
        };
        matters.set(item.id, item);
      }
      const body = storedDeliveryBody(owner, report.delegationId, result);
      item.created = Math.min(item.created, report.at);
      item.updated = Math.max(item.updated, report.at);
      const matched = legacy.tasks.some(task => task.id === result.taskId &&
        task.matterId === result.matterId && task.sessionId === result.sessionId);
      item.reports.push({
        title: redact(result.title), summary: redact(result.summary), at: report.at,
        ...(itemId(report.id) && {reportId: report.id}), ...(itemId(result.taskId) && {taskId: result.taskId}),
        ...(timestamp(result.delivery?.version) && result.delivery.version > 0 && {version: result.delivery.version}),
        ...(body && {body: redact(body.text)}),
        ...(matched && result.files?.length && {
          files: result.files.map(file => portableFile(db, file, result.sessionId, redact)),
        }),
      });
    }
  }
  return [...matters.values()];
}

export function preparationMatter(item: Preparation, redact: Redact): PortableMatter {
  return {
    id: item.id, title: redact(item.title), goal: redact(item.reason),
    created: item.created, updated: item.adoptedAt ?? item.published, status: 'done',
    tasks: [], reports: [{
      title: redact(item.title), summary: redact(item.source), body: redact(item.body), at: item.published,
    }],
  };
}

export function readPortableMatter(value: unknown, redact: Redact): PortableMatter {
  if (!record(value) || !itemId(value.id) || typeof value.title !== 'string' || typeof value.goal !== 'string' ||
      !timestamp(value.created) || !timestamp(value.updated)) return invalidBackup();
  const { id, created, updated, status } = value;
  const body = (row: Record<string, unknown>) =>
    typeof row.body === 'string' ? { body: redact(row.body) } : {};
  const readFile = (file: unknown): PortableFile => {
    if (!record(file) || !textValue(file.name) || !timestamp(file.at) ||
        (file.version !== undefined && !isArchivedDeliveryVersion(file.version))) return invalidBackup();
    return {name: redact(basename(file.name)), at: file.at,
      ...(file.version && {version: file.version}), ...body(file)};
  };
  return {
    id, created, updated, title: redact(value.title), goal: redact(value.goal),
    ...((status === 'todo' || status === 'doing' || status === 'done') && {status}),
    tasks: rows(value.tasks, task => {
      if (!record(task) || !itemId(task.id) || !textValue(task.title) || !textValue(task.goal) ||
          !textValue(task.summary) || !textValue(task.status) || !timestamp(task.created) || !timestamp(task.updated))
        return invalidBackup();
      return {
        id: task.id, title: redact(task.title), goal: redact(task.goal), summary: redact(task.summary),
        status: redact(task.status), created: task.created, updated: task.updated,
        runs: rows(task.runs, run => {
          if (!record(run) || !itemId(run.id) || !timestamp(run.at) || !textValue(run.status) || !textValue(run.summary))
            return invalidBackup();
          return {id: run.id, at: run.at, status: redact(run.status), summary: redact(run.summary)};
        }),
        files: rows(task.files, readFile),
      };
    }),
    reports: rows(value.reports, report => {
      if (!record(report) || !textValue(report.title) || !textValue(report.summary) || !timestamp(report.at))
        return invalidBackup();
      if ((report.reportId !== undefined && !itemId(report.reportId)) ||
          (report.taskId !== undefined && !itemId(report.taskId)) ||
          (report.version !== undefined && (!timestamp(report.version) || report.version < 1))) return invalidBackup();
      return {
        title: redact(report.title), summary: redact(report.summary), at: report.at, ...body(report),
        ...(report.reportId && {reportId: report.reportId}), ...(report.taskId && {taskId: report.taskId}),
        ...(report.version && {version: report.version}),
        ...(report.files !== undefined && {files: rows(report.files, readFile)}),
      };
    }),
  };
}

export function readPortableGoal(value: unknown, redact: Redact): Goal {
  if (!record(value) || !itemId(value.id) || !textValue(value.title) || !textValue(value.progress) ||
      !textValue(value.next) || !timestamp(value.updated) || !timestamp(value.due) ||
      !timestamp(value.version) || !timestamp(value.cadenceDays) ||
      (value.followup !== undefined && value.followup !== 'periodic' && value.followup !== 'once' && value.followup !== 'progress') ||
      (value.state !== 'active' && value.state !== 'paused' && value.state !== 'cancelled' && value.state !== 'completed'))
    return invalidBackup();
  const reps = value.repetitions;
  let repetitions: Goal['repetitions'];
  if (reps !== undefined) {
    if (!record(reps) || !timestamp(reps.target) || reps.target < 1 || reps.target > 99 ||
      !timestamp(reps.completed) || reps.completed > reps.target) return invalidBackup();
    repetitions = {target: reps.target, completed: reps.completed};
  }
  return {
    id: value.id, title: redact(value.title), state: value.state,
    ...(value.calendarSchedule === true && {calendarSchedule: true}),
    ...(repetitions && {repetitions}),
    progress: redact(value.progress), next: redact(value.next), updated: value.updated,
    version: value.version, cadenceDays: value.cadenceDays, due: value.due,
    ...(value.followup !== undefined && {followup: value.followup}),
    ...(timestamp(value.created) && {created: value.created}),
    ...(timestamp(value.deadline) && {deadline: value.deadline}),
    ...(textValue(value.lastNote) && {lastNote: redact(value.lastNote)}),
    stages: rows(value.stages, stage => {
      if (!record(stage) || !itemId(stage.id) || !textValue(stage.title) || typeof stage.done !== 'boolean')
        return invalidBackup();
      return { id: stage.id, title: redact(stage.title), done: stage.done,
        tasks: rows(stage.tasks, task => textValue(task) ? redact(task) : invalidBackup()) };
    }),
    results: rows(value.results, result => {
      if (!record(result) || !itemId(result.id) || !textValue(result.title) || !textValue(result.body) || !timestamp(result.at))
        return invalidBackup();
      const evidence = result.evidence;
      return {
        id: result.id, title: redact(result.title), body: redact(result.body), at: result.at,
        ...(itemId(result.stageId) && {stageId: result.stageId}),
        ...(record(evidence) && itemId(evidence.runId) && timestamp(evidence.goalVersion) && {evidence: {
          runId: evidence.runId, goalVersion: evidence.goalVersion,
          ...(textValue(evidence.stageTitle) && {stageTitle: redact(evidence.stageTitle)}),
          ...(timestamp(evidence.version) && {version: evidence.version}),
        }}),
      };
    }),
    ...(value.progressLog !== undefined && {progressLog: rows(value.progressLog, entry => {
      if (!record(entry) || !itemId(entry.id) || !timestamp(entry.at) || !textValue(entry.text)) return invalidBackup();
      return {
        id: entry.id, at: entry.at, text: redact(entry.text),
        ...(itemId(entry.stageId) && {stageId: entry.stageId}),
        ...(textValue(entry.stageTitle) && {stageTitle: redact(entry.stageTitle)}),
      };
    })}),
    ...(value.planChanges !== undefined && {planChanges: rows(value.planChanges, entry => {
      if (!record(entry) || !itemId(entry.id) || !timestamp(entry.at) || !textValue(entry.reason) || !textValue(entry.summary))
        return invalidBackup();
      return {id: entry.id, at: entry.at, reason: redact(entry.reason), summary: redact(entry.summary)};
    })}),
    ...(value.scheduleLog !== undefined && {scheduleLog: rows(value.scheduleLog, entry => {
      if (!record(entry) || !itemId(entry.id) || !timestamp(entry.at) || !timestamp(entry.from) ||
          !timestamp(entry.through) || !timestamp(entry.count) || !textValue(entry.reason) ||
          (entry.kind !== 'coalesced' && entry.kind !== 'skipped')) return invalidBackup();
      return {
        id: entry.id, at: entry.at, kind: entry.kind, from: entry.from, through: entry.through,
        count: entry.count, reason: redact(entry.reason),
      };
    })}),
  };
}

const kinds = ['fact', 'preference', 'procedure', 'checkpoint', 'person', 'commitment', 'waiting'] as const;
export function readPortableMemory(value: unknown, redact: Redact): TextNote {
  if (!record(value) || !itemId(value.id) || !textValue(value.topic) || !textValue(value.text) ||
      !timestamp(value.sourceAt) && value.sourceAt !== undefined || !timestamp(value.updatedAt) ||
      !timestamp(value.version) || value.version === 0 ||
      (value.state !== 'pending' && value.state !== 'accepted') ||
      (value.scope !== 'global' && value.scope !== 'session')) return invalidBackup();
  const kind = kinds.find(kind => kind === value.kind);
  if (!kind) return invalidBackup();
  const origin = value.origin;
  return {
    id: value.id, kind, topic: redact(value.topic), text: redact(value.text),
    scope: value.scope, scopeId: '*', state: value.state, version: value.version,
    updatedAt: value.updatedAt, ...(timestamp(value.sourceAt) && {sourceAt: value.sourceAt}),
    ...(value.manual === true && {manual: true}),
    ...((origin === 'explicit' || origin === 'corrected' || origin === 'inferred') && {origin}),
    evidence: [],
    ...(value.sources !== undefined && {sources: rows(value.sources, source => {
      if (!record(source) || !textValue(source.name)) return invalidBackup();
      return {name: redact(source.name), ...(timestamp(source.at) && {at: source.at}), unavailable: true};
    })}),
  };
}

export function readPortableRule(value: unknown, redact: Redact): ForbiddenTopicRule {
  if (!record(value) || !itemId(value.id) || !textValue(value.topic) || !timestamp(value.at) ||
      (value.releasedAt !== undefined && !timestamp(value.releasedAt))) return invalidBackup();
  return {
    id: value.id, topic: redact(value.topic), at: value.at,
    ...(timestamp(value.releasedAt) && {releasedAt: value.releasedAt}),
    fingerprints: rows(value.fingerprints, profile => {
      if (!record(profile) || !timestamp(profile.minimum)) return invalidBackup();
      return {
        words: rows(profile.words, hash => typeof hash === 'string' && /^[0-9a-f]{32}$/.test(hash) ? hash : invalidBackup()),
        minimum: profile.minimum,
      };
    }),
  };
}
