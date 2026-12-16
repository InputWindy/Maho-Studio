import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isValidDigest, isValidId } from '../../../sdk/index.mjs';

// The host chooses a durable local ledger shared by all competing workers.
// Only a newly inserted row can represent a new assignment. Rows have no TTL.
export function claimAssetWork(path, { assetId, revision, owner, brief, assignmentType }) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new TypeError('Choose one absolute local ledger path');
  }
  if (![assetId, revision, owner, assignmentType].every(isValidId) || !isValidDigest(brief)) {
    throw new TypeError('Invalid work identity, owner, assignment type or brief digest');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = 15000;
      CREATE TABLE IF NOT EXISTS asset_assignments (
        asset TEXT NOT NULL, revision TEXT NOT NULL, owner TEXT NOT NULL,
        brief TEXT NOT NULL, assignment TEXT NOT NULL,
        PRIMARY KEY (asset, revision)
      ) STRICT;`);
    const result = db.prepare(`INSERT INTO asset_assignments VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (asset, revision) DO NOTHING`).run(assetId, revision, owner, brief, assignmentType);
    const current = db.prepare(`SELECT asset AS assetId, revision, owner, brief, assignment AS assignmentType
      FROM asset_assignments WHERE asset = ? AND revision = ?`).get(assetId, revision);
    if (current.brief !== brief) throw new Error('Changed brief under an existing revision');
    return { ...current, inserted: result.changes === 1 };
  } finally {
    db.close();
  }
}
