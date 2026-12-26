import type { DatabaseSync } from 'node:sqlite';

export function ensureCheckpointStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ptc_checkpoints(
      sid TEXT NOT NULL,
      root TEXT NOT NULL,
      params TEXT NOT NULL,
      path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      result TEXT NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(sid, root, params, path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ptc_checkpoints_file_sha
      ON ptc_checkpoints(sid, root, path, sha256, updated DESC);
  `);
}
