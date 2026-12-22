#!/usr/bin/env node
/**
 * DB backup (audit 2026-12-22: no backup existed — single SQLite on the box).
 * Hardened on operator review 2026-12-22:
 *  - Uses SQLite's ONLINE BACKUP API (better-sqlite3 db.backup()), which is
 *    WAL-safe and does not take a long read lock on the live DB the way
 *    VACUUM INTO can. Falls back to `sqlite3 .backup` (same online API).
 *  - Refuses to run during market hours (09:00–15:45 IST weekdays) unless
 *    BACKUP_ALLOW_INTRADAY=1 — schedule it off-hours (e.g. 16:30 IST).
 *  - Retention is bounded by COUNT and TOTAL SIZE so snapshots cannot fill
 *    the disk: BACKUP_KEEP (default 7) and BACKUP_MAX_TOTAL_MB (default
 *    2048); oldest are pruned until both hold. A single snapshot larger
 *    than the size cap is kept (never delete the only copy) with a warning.
 *
 *   node scripts/db-backup.mjs
 *
 * Env:
 *   DB_PATH              source db (default data/project-r.db)
 *   BACKUP_DIR           destination dir (default data/backups)
 *   BACKUP_KEEP          snapshots to retain (default 7)
 *   BACKUP_MAX_TOTAL_MB  total snapshot budget MB (default 2048)
 *   BACKUP_ALLOW_INTRADAY=1  override the market-hours refusal
 *   BACKUP_UPLOAD_CMD    optional shell command run with the snapshot path
 *                        as $1 for off-box copy. Charan supplies this.
 */
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'project-r.db');
const backupDir = process.env.BACKUP_DIR || path.join(process.cwd(), 'data', 'backups');
const keep = Math.max(1, Number(process.env.BACKUP_KEEP || 7));
const maxTotalBytes = Math.max(1, Number(process.env.BACKUP_MAX_TOTAL_MB || 2048)) * 1024 * 1024;

function istMinuteAndWeekday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (k) => parts.find((p) => p.type === k)?.value ?? '';
  return { minute: Number(get('hour')) * 60 + Number(get('minute')), weekday: get('weekday') };
}

const { minute, weekday } = istMinuteAndWeekday();
const marketHours = weekday !== 'Sat' && weekday !== 'Sun' && minute >= 9 * 60 && minute < 15 * 60 + 45;
if (marketHours && process.env.BACKUP_ALLOW_INTRADAY !== '1') {
  console.error('db-backup: refusing during market hours (09:00–15:45 IST) — schedule off-hours, or BACKUP_ALLOW_INTRADAY=1 to override.');
  process.exit(2);
}

if (!existsSync(dbPath)) {
  console.error(`db-backup: source not found: ${dbPath}`);
  process.exit(1);
}
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(backupDir, `project-r-${stamp}.db`);

// Online backup API: consistent snapshot, WAL-safe, brief locks only.
try {
  const Database = (await import('better-sqlite3')).default;
  const db = new Database(dbPath, { readonly: true });
  db.pragma('busy_timeout = 5000');
  await db.backup(dest);
  db.close();
} catch {
  execFileSync('sqlite3', [dbPath, `.backup '${dest.replace(/'/g, "''")}'`]);
}
console.log(`db-backup: wrote ${dest} (${statSync(dest).size} bytes)`);

// Prune oldest until count AND total-size budgets hold (keep ≥1 always).
let snapshots = readdirSync(backupDir)
  .filter((f) => f.startsWith('project-r-') && f.endsWith('.db'))
  .sort()
  .map((f) => ({ name: f, size: statSync(path.join(backupDir, f)).size }));
let total = snapshots.reduce((a, s) => a + s.size, 0);
while (snapshots.length > 1 && (snapshots.length > keep || total > maxTotalBytes)) {
  const old = snapshots.shift();
  unlinkSync(path.join(backupDir, old.name));
  total -= old.size;
  console.log(`db-backup: pruned ${old.name}`);
}
if (total > maxTotalBytes) {
  console.warn(`db-backup: WARNING single snapshot ${total} bytes exceeds BACKUP_MAX_TOTAL_MB budget — kept anyway (only copy); raise the budget or move BACKUP_DIR off-box.`);
}

if (process.env.BACKUP_UPLOAD_CMD) {
  execSync(`${process.env.BACKUP_UPLOAD_CMD} ${JSON.stringify(dest)}`, { stdio: 'inherit' });
  console.log('db-backup: upload command completed');
} else {
  console.log('db-backup: BACKUP_UPLOAD_CMD not set — snapshot is LOCAL ONLY (same disk as prod DB)');
}
