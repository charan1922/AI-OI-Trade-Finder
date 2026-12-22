#!/usr/bin/env node
/**
 * DB backup (audit 2026-12-22: no backup existed — single SQLite on the box).
 *
 *   node scripts/db-backup.mjs
 *
 * Env:
 *   DB_PATH            source db (default data/project-r.db)
 *   BACKUP_DIR         destination dir (default data/backups)
 *   BACKUP_KEEP        snapshots to retain (default 14)
 *   BACKUP_UPLOAD_CMD  optional shell command run with the snapshot path as
 *                      $1 for off-box copy (e.g. an rclone/aws s3 cp line).
 *                      Charan supplies this — no destination is assumed.
 *
 * Uses VACUUM INTO for a consistent snapshot while the app is running.
 * Schedule it (cron/systemd timer on the box) — this script is one run.
 */
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'project-r.db');
const backupDir = process.env.BACKUP_DIR || path.join(process.cwd(), 'data', 'backups');
const keep = Number(process.env.BACKUP_KEEP || 14);

if (!existsSync(dbPath)) {
  console.error(`db-backup: source not found: ${dbPath}`);
  process.exit(1);
}
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(backupDir, `project-r-${stamp}.db`);

// better-sqlite3 ships with the app; fall back to sqlite3 CLI.
try {
  const Database = (await import('better-sqlite3')).default;
  const db = new Database(dbPath, { readonly: true });
  db.prepare('VACUUM INTO ?').run(dest);
  db.close();
} catch {
  execFileSync('sqlite3', [dbPath, `VACUUM INTO '${dest.replace(/'/g, "''")}'`]);
}
console.log(`db-backup: wrote ${dest} (${statSync(dest).size} bytes)`);

const snapshots = readdirSync(backupDir)
  .filter((f) => f.startsWith('project-r-') && f.endsWith('.db'))
  .sort();
for (const old of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
  unlinkSync(path.join(backupDir, old));
  console.log(`db-backup: pruned ${old}`);
}

if (process.env.BACKUP_UPLOAD_CMD) {
  execSync(`${process.env.BACKUP_UPLOAD_CMD} ${JSON.stringify(dest)}`, { stdio: 'inherit' });
  console.log('db-backup: upload command completed');
} else {
  console.log('db-backup: BACKUP_UPLOAD_CMD not set — snapshot is LOCAL ONLY (same disk as prod DB)');
}
