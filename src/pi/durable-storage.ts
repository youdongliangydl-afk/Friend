import { installRunProgress, runProgressTables, runProgressTriggers } from './run-progress-store';
import { installSpawnLedger, spawnLedgerTables, spawnLedgerTriggers } from './spawn-ledger';
import { installWaitLedger, waitLedgerTables, waitLedgerTriggers } from './wait-ledger';
import { installWaitAuthority, authorityTables, authorityTriggers } from './wait-authority';
import { installReviewBatch } from './review-batch';
import { installReviewUsage } from './review-usage';
import { installReviewCheckpoints } from './review-checkpoints';
import { installToolEffects } from './tool-effects';
import { installChildReceipts } from './child-receipts';
import { installDurableMaterials } from './durable-materials';
import { installDraftRestore } from './draft-restore';
import { installInputHandoffs } from './input-handoff';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Execution migrations have their own identity. Other stores may use PRAGMA user_version. */
export type ExecutionMigration = {
  version: number;
  tables: readonly string[];
  triggers?: readonly string[];
  install(db: DatabaseSync): void;
};

export class ExecutionUpgradeBlocked extends Error {
  readonly code = 'FRIEND_UPGRADE_BLOCKED';
  constructor(cause: unknown) {
    super('无法安全打开当前版本的执行记录。已停止派发和自动恢复。', { cause });
  }
}

const migrations: ExecutionMigration[] = [
  {
    version: 1,
    tables: [
      'pi_execution_lifecycle',
      'pi_draft_restores',
      'pi_input_handoffs',
      'pi_child_receipts',
      'pi_material_scopes',
      'pi_durable_materials',
      'pi_tool_effects',
      'pi_tool_attempts',
    ],
    triggers: [
      'clear_pi_draft_restores',
      'pi_child_receipts_forget',
      'pi_material_revoke',
      'pi_material_forget',
      'pi_material_drop_command',
      'pi_material_finish',
      'pi_material_guard_INSERT',
      'pi_material_guard_UPDATE',
      'pi_material_prune_INSERT',
      'pi_material_prune_UPDATE',
    ],
    install(db) {
      installInputHandoffs(db);
      installChildReceipts(db);
      installDurableMaterials(db);
      installDraftRestore(db);
      installToolEffects(db);
      db.exec(`CREATE TABLE pi_execution_lifecycle(
      id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, pid INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('starting','ready','asleep','closing','closed')),
      at INTEGER NOT NULL, was_interrupted INTEGER NOT NULL CHECK(was_interrupted IN (0,1))
    ) STRICT;`);
    },
  },
  {
    version: 2,
    tables: [
      'pi_review_accounts',
      'pi_review_steps',
      'pi_review_attempts',
      'pi_review_batches',
      'pi_review_batch_items',
      'pi_review_usage_bindings',
      'pi_review_usage',
    ],
    triggers: [
      'pi_review_admit',
      'pi_review_route',
      'pi_review_forget',
      'pi_review_usage_forget',
      'pi_review_batches_forget',
    ],
    install(db) {
      installReviewCheckpoints(db);
      installReviewBatch(db);
      installReviewUsage(db);
    },
  },
  {
    version: 3,
    tables: [...spawnLedgerTables, ...waitLedgerTables, ...authorityTables, ...runProgressTables],
    triggers: [...spawnLedgerTriggers, ...waitLedgerTriggers, ...authorityTriggers, ...runProgressTriggers],
    install(db) {
      installSpawnLedger(db);
      installWaitLedger(db);
      installWaitAuthority(db);
      installRunProgress(db);
    },
  },
];

function fingerprint(db: DatabaseSync, { tables, triggers }: ExecutionMigration) {
  const schema = db.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE tbl_name=? AND type IN ('table','index') ORDER BY type, name`);
  const hash = createHash('sha256');
  for (const name of tables) {
    const parts = schema.all(name);
    if (!parts.some((p) => p.type === 'table' && p.name === name && p.sql)) throw Error('缺少执行记录表');
    hash.update(JSON.stringify(parts));
  }
  // Cleanup triggers may be attached to legacy tables. They are part of the
  // retention contract even if the referenced tables and indexes are intact.
  const trigger = db.prepare("SELECT tbl_name, name, sql FROM sqlite_schema WHERE type='trigger' AND name=?");
  for (const name of triggers ?? []) {
    const row = trigger.get(name);
    if (!row?.sql) throw Error('缺少执行记录清理规则');
    hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}

/** Install the base tables and all steps in the same transaction, before older
 * startup code can alter any queued input, task or report. A partial schema is
 * not evidence of a successful migration. Never wipe or auto-downgrade it. */
export function migrateExecution(
  db: DatabaseSync,
  base: () => void,
  steps: readonly ExecutionMigration[] = migrations,
) {
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS pi_execution_migrations(
      version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, fingerprint TEXT NOT NULL
    ) STRICT`);
    const recorded = db
      .prepare('SELECT version,fingerprint FROM pi_execution_migrations ORDER BY version')
      .all();
    if (recorded.length > steps.length || recorded.some((row, i) => row.version !== i + 1))
      throw Error('执行记录的版本无法识别');
    base();
    const save = db.prepare(
      'INSERT INTO pi_execution_migrations(version,applied_at,fingerprint) VALUES(?,?,?)',
    );
    for (const [i, step] of steps.entries()) {
      if (step.version !== i + 1) throw Error('执行记录升级顺序不正确');
      const row = recorded[i];
      if (row) {
        if (row.fingerprint !== fingerprint(db, step)) throw Error('执行记录结构发生变化');
      } else {
        const prior = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?');
        if ([...step.tables, ...(step.triggers ?? [])].some((name) => prior.get(name)))
          throw Error('升级记录缺失，拒绝猜测旧表的含义');
        step.install(db);
        save.run(step.version, Date.now(), fingerprint(db, step));
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } finally {
      db.exec('PRAGMA query_only=ON');
    }
    throw new ExecutionUpgradeBlocked(error);
  }
}
