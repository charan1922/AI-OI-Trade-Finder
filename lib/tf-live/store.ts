import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { prisma } from '@/lib/db';
import type { TfEndpoint } from '@/lib/tf-live/endpoints';
import { TF_BOARD_ENDPOINTS, TF_INDEX_ENDPOINTS } from '@/lib/tf-live/endpoints';
import { parseTfBoard, parseTfIndices } from '@/lib/tf-live/parse';

const SESSION_KEY_ENV = 'TF_LIVE_SESSION_KEY';
const MAX_TOKEN_LENGTH = 8_000;

let tablesReady = false;

async function ensureTables(): Promise<void> {
  if (tablesReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS tf_live_session (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      encryptedLt   TEXT NOT NULL,
      encryptedAt   TEXT NOT NULL,
      jwtExpiresAt  TEXT,
      updatedAt     TEXT NOT NULL,
      verifiedAt    TEXT,
      lastError     TEXT
    )
  `);
  // Guarded ALTER for boxes whose tf_live_session predates this column —
  // CREATE TABLE IF NOT EXISTS is a no-op once the table already exists.
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE tf_live_session ADD COLUMN jwtExpiresAt TEXT`);
  } catch {
    /* column already exists */
  }
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS tf_live_captures (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      capturedAt  TEXT NOT NULL,
      endpoint    TEXT NOT NULL,
      status      TEXT NOT NULL,
      payloadHash TEXT,
      payloadJson TEXT,
      error       TEXT
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_tf_live_captures_at ON tf_live_captures(capturedAt)`);
  // Every board/race/snapshot reader filters `endpoint IN (…) AND status = 'success' AND
  // date(datetime(capturedAt, …)) = ?`. The function on capturedAt defeats the index above,
  // so without this one each read walked all ~33k rows (payloads included). Measured
  // 2026-12-09 on a cold box: /login 17–60s, /api/health 2.5s, ~10 MB/s of disk reads with
  // nobody using the app; with it the filters run from this covering index (0 MB/s, 0.14s).
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_tf_live_captures_ep_status_at ON tf_live_captures(endpoint, status, capturedAt)`
  );
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS tf_live_rows (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      captureId   INTEGER NOT NULL,
      rowKey      TEXT NOT NULL,
      symbol      TEXT,
      payloadJson TEXT NOT NULL,
      UNIQUE(captureId, rowKey)
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_tf_live_rows_symbol ON tf_live_rows(symbol)`);
  // tf_live_session (the retired lt/at tokens) and tf_live_rows (parsed rows
  // nothing read) are kept only because schema.prisma declares them and old
  // boxes hold data in them — no code writes or reads them any more.
  // The browser-relay's cookie jar:
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS tf_browser_session (
      id                INTEGER PRIMARY KEY CHECK (id = 1),
      encryptedCookies  TEXT NOT NULL,
      updatedAt         TEXT NOT NULL,
      verifiedAt        TEXT,
      lastError         TEXT
    )
  `);
  tablesReady = true;
}

function sessionKey(): Buffer {
  const value = process.env[SESSION_KEY_ENV];
  if (!value) throw new Error(`${SESSION_KEY_ENV} is not configured`);
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error(`${SESSION_KEY_ENV} must be a base64-encoded 32-byte key`);
  return key;
}

/** Fail before accepting a sensitive value if encrypted storage is not ready. */
export function assertTfLiveSessionKeyConfigured(): void {
  sessionKey();
}

function encryptValue(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sessionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptValue(encrypted: string): string {
  const [version, ivText, tagText, ciphertextText] = encrypted.split(':');
  if (version !== 'v1' || !ivText || !tagText || !ciphertextText) throw new Error('stored TradeFinder token is malformed');
  const decipher = createDecipheriv('aes-256-gcm', sessionKey(), Buffer.from(ivText, 'base64'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextText, 'base64')), decipher.final()]).toString('utf8');
}

// ─── Browser-relay cookie session (lib/tf-live/browser.ts) ──────────────────

export interface TfBrowserSessionStatus {
  configured: boolean;
  updatedAt: string | null;
  verifiedAt: string | null;
  lastError: string | null;
}

/** Store the cookie jar the browser relay injects to start out logged in.
 *  Encrypted at rest (AES-256-GCM, TF_LIVE_SESSION_KEY). */
export async function saveTfBrowserCookies(cookieHeader: string): Promise<void> {
  if (!cookieHeader || cookieHeader.length > MAX_TOKEN_LENGTH) {
    throw new Error('cookie header is empty or too large');
  }
  await ensureTables();
  const now = new Date().toISOString();
  await prisma.$executeRawUnsafe(
    `INSERT INTO tf_browser_session (id, encryptedCookies, updatedAt, verifiedAt, lastError)
     VALUES (1, ?, ?, NULL, NULL)
     ON CONFLICT(id) DO UPDATE SET
       encryptedCookies = excluded.encryptedCookies,
       updatedAt = excluded.updatedAt,
       verifiedAt = NULL,
       lastError = NULL`,
    encryptValue(cookieHeader),
    now
  );
}

/** Used by the browser relay only; never return this from a Route Handler. */
export async function getTfBrowserCookies(): Promise<string | null> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT encryptedCookies FROM tf_browser_session WHERE id = 1`
  )) as { encryptedCookies: string }[];
  const row = rows[0];
  return row ? decryptValue(row.encryptedCookies) : null;
}

/** Store a jar the worker reported back after TradeFinder's page renewed its
 *  own token in-browser. Deliberately does NOT touch updatedAt: that timestamp
 *  is the paste's identity (cookieVersion) — a renewal is the same login
 *  continuing, not a new paste, so it must neither lift a logged-out park nor
 *  make the worker reopen Chromium to apply cookies it already holds.
 *  Conditional on `expectedUpdatedAt` (the paste version the caller judged
 *  against): a fresh paste landing mid-report must never be overwritten by a
 *  renewal of the login it replaced. Returns false when no paste exists to
 *  renew, or the paste changed under us. */
export async function saveRenewedTfBrowserCookies(
  cookieHeader: string,
  expectedUpdatedAt: string | null,
): Promise<boolean> {
  if (!cookieHeader || cookieHeader.length > MAX_TOKEN_LENGTH) {
    throw new Error('cookie header is empty or too large');
  }
  await ensureTables();
  const changed = await prisma.$executeRawUnsafe(
    `UPDATE tf_browser_session
        SET encryptedCookies = ?, verifiedAt = ?, lastError = NULL
      WHERE id = 1 AND updatedAt IS ?`,
    encryptValue(cookieHeader),
    new Date().toISOString(),
    expectedUpdatedAt
  );
  return Number(changed) > 0;
}

export async function getTfBrowserSessionStatus(): Promise<TfBrowserSessionStatus> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT updatedAt, verifiedAt, lastError FROM tf_browser_session WHERE id = 1`
  )) as { updatedAt: string; verifiedAt: string | null; lastError: string | null }[];
  const row = rows[0];
  return row
    ? { configured: true, updatedAt: row.updatedAt, verifiedAt: row.verifiedAt, lastError: row.lastError }
    : { configured: false, updatedAt: null, verifiedAt: null, lastError: null };
}

/** Called by the browser relay after every capture attempt: `ok` on at least
 *  one successful TradeFinder response seen, otherwise `error` describing why
 *  (crash, looks logged out, no response at all yet). */
export async function recordTfBrowserOutcome(ok: boolean, error?: string): Promise<void> {
  await ensureTables();
  const now = new Date().toISOString();
  if (ok) {
    await prisma.$executeRawUnsafe(`UPDATE tf_browser_session SET verifiedAt = ?, lastError = NULL WHERE id = 1`, now);
  } else {
    await prisma.$executeRawUnsafe(`UPDATE tf_browser_session SET lastError = ? WHERE id = 1`, error ?? 'unknown error');
  }
}

/** Retain an immutable response without exposing it through status APIs. */
export async function recordTfLiveCapture(input: {
  endpoint: string;
  status: 'success' | 'error';
  payloadJson?: string;
  error?: string;
}): Promise<number> {
  await ensureTables();
  const hash = input.payloadJson ? createHash('sha256').update(input.payloadJson).digest('hex') : null;
  await prisma.$executeRawUnsafe(
    `INSERT INTO tf_live_captures (capturedAt, endpoint, status, payloadHash, payloadJson, error) VALUES (?, ?, ?, ?, ?, ?)`,
    new Date().toISOString(),
    input.endpoint,
    input.status,
    hash,
    input.payloadJson ?? null,
    input.error ?? null
  );
  const idRows = (await prisma.$queryRawUnsafe(`SELECT last_insert_rowid() AS id`)) as { id: number }[];
  // Opportunistic prune, OFF-HOURS ONLY (operator review 2026-12-22: the
  // first version would mass-delete ~5 weeks on the first capture after
  // deploy, intraday, freezing the app incl. the position guard). The
  // window/batch guards live in pruneTfLiveCaptures; failure never blocks.
  if (Date.now() - (pruneState.__tfCapturePruneAt ?? 0) > 60 * 60_000) {
    pruneState.__tfCapturePruneAt = Date.now();
    void pruneTfLiveCaptures().catch(() => {});
  }
  return Number(idRows[0]?.id ?? 0);
}

/** Prune window: IST before 08:30 or from 16:00, or any weekend time.
 *  Never during market hours / the guard's critical window. Pure. */
export function isPruneWindowIST(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  if (get('weekday') === 'Sat' || get('weekday') === 'Sun') return true;
  const minute = Number(get('hour')) * 60 + Number(get('minute'));
  return minute < 8 * 60 + 30 || minute >= 16 * 60;
}

export const PRUNE_BATCH_ROWS = 500;
export const PRUNE_MAX_BATCHES = 20; // ≤10k rows per hourly run, yielding between batches

/** Retention (audit 2026-12-22: captures grew ~29MB/day unpruned), made
 *  SAFE on operator review: 90-day capture retention (replay/research
 *  history preserved), 180-day gate log, off-hours only, small batches
 *  with yields so no single DELETE can freeze the app/guard, and the
 *  backlog drains incrementally over successive off-hours runs instead
 *  of one mass delete. Same-minute duplicate payloads (worker retries)
 *  older than a day are deduped the same batched way. */
export async function pruneTfLiveCaptures(
  retentionDays = 90,
  now: Date = new Date()
): Promise<{ captures: number; duplicates: number; gateRows: number; skipped?: string }> {
  if (!isPruneWindowIST(now)) return { captures: 0, duplicates: 0, gateRows: 0, skipped: 'market-hours' };
  await ensureTables();
  const yieldTurn = () => new Promise((r) => setImmediate(r));
  const batchedDelete = async (sql: string, params: unknown[]): Promise<number> => {
    let total = 0;
    for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
      const n = await prisma.$executeRawUnsafe(sql, ...params);
      total += Number(n ?? 0);
      if (Number(n ?? 0) < PRUNE_BATCH_ROWS) break;
      await yieldTurn();
    }
    return total;
  };
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const captures = await batchedDelete(
    `DELETE FROM tf_live_captures WHERE id IN (SELECT id FROM tf_live_captures WHERE capturedAt < ? ORDER BY id LIMIT ${PRUNE_BATCH_ROWS})`,
    [cutoff]
  );
  const dupCutoff = new Date(now.getTime() - 86_400_000).toISOString();
  const duplicates = await batchedDelete(
    `DELETE FROM tf_live_captures WHERE id IN (
       SELECT c.id FROM tf_live_captures c
       WHERE c.payloadHash IS NOT NULL AND c.capturedAt < ?
         AND EXISTS (SELECT 1 FROM tf_live_captures k
                     WHERE k.endpoint = c.endpoint AND k.payloadHash = c.payloadHash
                       AND substr(k.capturedAt, 1, 16) = substr(c.capturedAt, 1, 16) AND k.id < c.id)
       ORDER BY c.id LIMIT ${PRUNE_BATCH_ROWS})`,
    [dupCutoff]
  );
  const gateRows = await batchedDelete(
    `DELETE FROM tf_gate_observations WHERE rowid IN (SELECT rowid FROM tf_gate_observations WHERE date < date('now', ?) LIMIT ${PRUNE_BATCH_ROWS})`,
    [`-${retentionDays * 2} days`]
  ).catch(() => 0); // gate log may not exist yet
  return { captures, duplicates, gateRows };
}

const pruneState = globalThis as unknown as { __tfCapturePruneAt?: number };

/** Wipe every stored capture and its rows — used to clear out the pile of
 *  error records left over from the lt/at-replay debugging period (2026-08-07/08)
 *  once the browser relay is confirmed working, so the /tf history tables
 *  start clean instead of showing weeks of now-irrelevant failures. Does NOT
 *  touch tf_live_session or tf_browser_session — those hold live credentials,
 *  not history. */
export async function clearTfLiveCaptureHistory(): Promise<void> {
  await ensureTables();
  await prisma.$executeRawUnsafe(`DELETE FROM tf_live_rows`);
  await prisma.$executeRawUnsafe(`DELETE FROM tf_live_captures`);
}

/**
 * UTC bounds of one IST calendar day, as the ISO strings `capturedAt` stores
 * (`2026-12-08T18:30:00.000Z` … `2026-12-09T18:30:00.000Z`). Add
 * `capturedAt >= from AND capturedAt < to` next to the existing
 * `date(datetime(capturedAt, '+5 hours', '+30 minutes')) = ?` filter: that function
 * call cannot use any index, so on its own it walks every row of the table.
 */
// Pairs with TF_DAY_SUCCESSES_SQL / TF_NEWEST_SUCCESS_SQL: every day-scoped capture read goes through these bounds so it stays on the (endpoint, status, capturedAt) index.
export function istDayUtcBounds(date: string): { from: string; to: string } {
  const from = new Date(`${date}T00:00:00+05:30`).toISOString();
  return { from, to: new Date(new Date(from).getTime() + 24 * 60 * 60 * 1000).toISOString() };
}

/** One feed's successful captures inside a UTC range, oldest first. Exported so
 *  scripts/verify-tf-capture-queries.ts asserts the plan of the EXACT text we run. */
export const TF_DAY_SUCCESSES_SQL = `SELECT id, endpoint, capturedAt, payloadJson FROM tf_live_captures
        WHERE endpoint = ? AND status = 'success' AND capturedAt >= ? AND capturedAt < ?
        ORDER BY capturedAt ASC`;

/** One feed's newest successful capture inside a UTC range and at or before an instant. */
export const TF_NEWEST_SUCCESS_SQL = `SELECT id, endpoint, capturedAt, payloadJson FROM tf_live_captures
        WHERE endpoint = ? AND status = 'success'
          AND capturedAt >= ? AND capturedAt < ? AND capturedAt <= ?
        ORDER BY capturedAt DESC LIMIT 1`;

export interface TfCaptureRow {
  id: number;
  endpoint: string;
  capturedAt: string;
  payloadJson: string | null;
}

/**
 * Successful captures of the given feeds on one IST day, oldest first, WITH payloads.
 *
 * One query per feed, merged here. The single `endpoint IN (…) ORDER BY capturedAt`
 * form made SQLite either scan the whole table or sort every payload, because no
 * index can deliver two endpoints interleaved by time. Per feed, the composite index
 * (endpoint, status, capturedAt) serves equality + equality + a capturedAt range with
 * the rows already in order — it reads one day (~1,000 rows), not the table.
 * Measured 2026-12-09: the table holds ~33k rows / 1.4 GB, today's slice 996 rows / 29 MB.
 */
export async function getTfSuccessesForDate(endpoints: readonly string[], date: string): Promise<TfCaptureRow[]> {
  await ensureTables();
  const { from, to } = istDayUtcBounds(date);
  const merged: TfCaptureRow[] = [];
  for (const endpoint of endpoints) {
    const rows = (await prisma.$queryRawUnsafe(TF_DAY_SUCCESSES_SQL, endpoint, from, to)) as TfCaptureRow[];
    merged.push(...rows);
  }
  return merged.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : a.capturedAt > b.capturedAt ? 1 : a.id - b.id));
}

/**
 * The newest successful capture across the given feeds, optionally inside one IST day
 * and/or at or before an instant. One indexed lookup per feed (newest row of
 * (endpoint, status, capturedAt), no sort), then the newest of those wins. The old
 * `endpoint IN (…) ORDER BY capturedAt DESC LIMIT 1` sorted every matching payload.
 */
export async function getNewestTfSuccess(
  endpoints: readonly string[],
  opts: { date?: string; atOrBefore?: string } = {}
): Promise<TfCaptureRow | null> {
  await ensureTables();
  const bounds = opts.date ? istDayUtcBounds(opts.date) : null;
  let newest: TfCaptureRow | null = null;
  for (const endpoint of endpoints) {
    const rows = (await prisma.$queryRawUnsafe(
      TF_NEWEST_SUCCESS_SQL,
      endpoint,
      bounds?.from ?? '',
      bounds?.to ?? '9999',
      // ISO strings compare in time order; '9999' = no upper bound.
      opts.atOrBefore ?? '9999'
    )) as TfCaptureRow[];
    const row = rows[0];
    if (row && (!newest || row.capturedAt > newest.capturedAt)) newest = row;
  }
  return newest;
}

/** Latest capture per endpoint, for the /tf status panel's headline chips. */
export async function getLatestTfLiveCaptures(): Promise<
  { endpoint: string; capturedAt: string; status: string; error: string | null }[]
> {
  await ensureTables();
  // The old form (`capturedAt = (SELECT MAX(capturedAt) … WHERE c2.endpoint = c.endpoint)`) ran that
  // subquery once per table row. Here: the distinct feeds (a covering-index scan), then ONE indexed
  // lookup per feed and status — the newest row of (endpoint, status, capturedAt) — newest wins.
  // Newest by capturedAt, exactly as before (NOT by id: ids follow insertion order, which a
  // backfilled or clock-skewed row would break).
  const feeds = (await prisma.$queryRawUnsafe(
    `SELECT DISTINCT endpoint FROM tf_live_captures ORDER BY endpoint`
  )) as { endpoint: string }[];
  const out: { endpoint: string; capturedAt: string; status: string; error: string | null }[] = [];
  for (const { endpoint } of feeds) {
    let newest: { endpoint: string; capturedAt: string; status: string; error: string | null } | null = null;
    for (const status of ['success', 'error'] as const) {
      const rows = (await prisma.$queryRawUnsafe(
        `SELECT endpoint, capturedAt, status, error FROM tf_live_captures
          WHERE endpoint = ? AND status = ? ORDER BY capturedAt DESC LIMIT 1`,
        endpoint,
        status
      )) as { endpoint: string; capturedAt: string; status: string; error: string | null }[];
      if (rows[0] && (!newest || rows[0].capturedAt > newest.capturedAt)) newest = rows[0];
    }
    if (newest) out.push(newest);
  }
  return out;
}

/** When TradeFinder last served data (any tracked feed), or null. Read by every
 *  worker config poll, so it walks the capturedAt index newest-first and stops
 *  at the first success. */
export async function getLastTfSuccessAt(): Promise<string | null> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT capturedAt FROM tf_live_captures WHERE status = 'success' ORDER BY capturedAt DESC LIMIT 1`
  )) as { capturedAt: string }[];
  return rows[0]?.capturedAt ?? null;
}

/** Successes and errors per feed on one IST calendar date — the counts on /tf. */
export async function getTfCaptureCountsForDate(
  date: string
): Promise<{ endpoint: string; success: number; error: number }[]> {
  await ensureTables();
  const { from, to } = istDayUtcBounds(date);
  const rows = (await prisma.$queryRawUnsafe(
    `
    SELECT endpoint,
           SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error
      FROM tf_live_captures
     WHERE capturedAt >= ? AND capturedAt < ?
       AND date(datetime(capturedAt, '+5 hours', '+30 minutes')) = ?
     GROUP BY endpoint
  `,
    from,
    to,
    date
  )) as { endpoint: string; success: unknown; error: unknown }[];
  // SQLite SUMs arrive as BigInt, which JSON cannot serialize — normalize here.
  return rows.map((r) => ({ endpoint: r.endpoint, success: Number(r.success ?? 0), error: Number(r.error ?? 0) }));
}

/** Every successful capture time on one IST date for the given feeds, oldest
 *  first — the /tf time picker's stops. */
export async function getTfCaptureTimesForDate(endpoints: readonly TfEndpoint[], date: string): Promise<string[]> {
  if (endpoints.length === 0) return [];
  await ensureTables();
  const { from, to } = istDayUtcBounds(date);
  const rows = (await prisma.$queryRawUnsafe(
    `
    SELECT capturedAt FROM tf_live_captures
     WHERE endpoint IN (${endpoints.map(() => '?').join(', ')}) AND status = 'success'
       AND capturedAt >= ? AND capturedAt < ?
       AND date(datetime(capturedAt, '+5 hours', '+30 minutes')) = ?
     ORDER BY capturedAt ASC
  `,
    ...endpoints,
    from,
    to,
    date
  )) as { capturedAt: string }[];
  return rows.map((r) => r.capturedAt);
}

/** Every IST calendar date with at least one SUCCESSFUL capture for the given
 *  endpoint, most recent first — the EOD page's date picker. */
export async function getTfLiveCaptureDates(endpoint: TfEndpoint): Promise<string[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `
    SELECT DISTINCT date(datetime(capturedAt, '+5 hours', '+30 minutes')) AS captureDate
    FROM tf_live_captures
    WHERE endpoint = ? AND status = 'success'
    ORDER BY captureDate DESC
  `,
    endpoint
  )) as { captureDate: string }[];
  return rows.map((r) => r.captureDate);
}

/** The LAST successful capture on the given IST calendar date for one
 *  endpoint — the EOD (closing) snapshot, not an intraday one, even if the
 *  collector ran several times that day. Returns the raw parsed payload plus
 *  when it was actually captured. */
export async function getTfLiveCaptureForDate(
  endpoint: TfEndpoint,
  date: string,
  /** ISO time: return the last capture AT OR BEFORE it (the /tf time picker). */
  atOrBefore?: string
): Promise<{ capturedAt: string; payload: unknown } | null> {
  const row = await getNewestTfSuccess([endpoint], { date, atOrBefore });
  if (!row || !row.payloadJson) return null;
  try {
    return { capturedAt: row.capturedAt, payload: JSON.parse(row.payloadJson) };
  } catch {
    return null;
  }
}

/** Everything TradeFinder's own `all_sector` board carries per stock — the
 *  complete set, verified against a real captured payload (2026-08-10: each
 *  leaf holds exactly Symbol, param_0..param_3 and nothing else). /sector-scope
 *  renders entirely from this, which is why `ltp` is here: without it that page
 *  needed a Dhan quote call purely to fill one column TradeFinder was already
 *  sending us. */
export interface TfSymbolQuote {
  ltp: number | null;
  rFactor: number | null;
  pctChange: number | null;
  previousClose: number | null;
}

/**
 * Per-symbol lookup from the MOST RECENT successful board capture
 * (TF_BOARD_ENDPOINTS),
 * whatever date that was — feeds the Live Urgency page's TF column. The schema
 * is owned by lib/tf-live/parse.ts and was CONFIRMED against a real payload
 * (2026-08-06), so nothing here guesses at field names; an unparseable payload
 * yields no rows rather than invented values.
 *
 * Note the deliberate difference from lib/tf-live/snapshot.ts: this returns the
 * latest capture from ANY date, because a display column showing yesterday's TF
 * number is acceptable. Anything feeding a TRADE decision must use the
 * date-scoped snapshot instead — a stale board must never be read as today's.
 */
export async function getLatestTfRFactorBySymbol(): Promise<{
  capturedAt: string | null;
  bySymbol: Map<string, TfSymbolQuote>;
}> {
  const row = await getNewestTfSuccess(TF_BOARD_ENDPOINTS);
  const bySymbol = new Map<string, TfSymbolQuote>();
  if (!row?.payloadJson) return { capturedAt: null, bySymbol };

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payloadJson);
  } catch {
    return { capturedAt: null, bySymbol };
  }
  const parsedRows = parseTfBoard(row.endpoint, parsed);
  for (const r of parsedRows) {
    bySymbol.set(r.symbol, { ltp: r.ltp, rFactor: r.rFactor, pctChange: r.pctChange, previousClose: r.previousClose });
  }
  return { capturedAt: row.capturedAt, bySymbol };
}

/**
 * The latest successful sector-values capture (TF_INDEX_ENDPOINTS) — TradeFinder's own per-index
 * chart values (param_3), used by /sector-scope's sector-level bar chart.
 * Same "latest from any date" rule as getLatestTfRFactorBySymbol above: this
 * feeds a display chart, never a trade decision.
 */
export async function getLatestTfDailyIndexValues(): Promise<{
  capturedAt: string | null;
  byIndex: Map<string, number>;
}> {
  const row = await getNewestTfSuccess(TF_INDEX_ENDPOINTS);
  const byIndex = new Map<string, number>();
  if (!row?.payloadJson) return { capturedAt: null, byIndex };

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payloadJson);
  } catch {
    return { capturedAt: null, byIndex };
  }
  for (const r of parseTfIndices(row.endpoint, parsed)) {
    if (r.value != null) byIndex.set(r.name, r.value);
  }
  return { capturedAt: row.capturedAt, byIndex };
}
