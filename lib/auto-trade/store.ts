/**
 * Auto-trade persistence — three tables, repo derived-table convention (raw
 * CREATE TABLE IF NOT EXISTS via Prisma, mirrored in schema.prisma so
 * `db push` keeps them):
 *
 *   auto_trades    — one row per position lifecycle (proposal → fill → exit)
 *   auto_orders    — every order sent to any broker, idempotency-keyed
 *   auto_decisions — append-only audit of every AI/guard/approval/system pass
 *
 * All updates go through the allowlisted column patch helpers — no dynamic
 * SQL from caller-supplied keys.
 */

import { prisma } from '@/lib/db';
import { parseOptionRollReason, type OptionRollReason } from '@/lib/trade-suggest/types';
import { correlationIdForOrder } from './brokers/adapter';
import { entryKindFromRow, type EntryKind, type EntryZone } from './entry-kind';
import type {
  AutoDecision,
  AutoOrder,
  AutoQuoteSnapshot,
  AutoTrade,
  OrderStatus,
  ToolTraceEntry,
  TradeStatus,
} from './types';

/** Columns added to auto_trades after it was first created — each one ALTERed in only when missing. */
const ADDED_TRADE_COLUMNS: readonly string[] = [
  // Would-have (shadow) figures for failed entries — backfilled from real
  // candles, display-only (see types.ts AutoTrade).
  'shadowEntryPremium REAL',
  'shadowExitPremium REAL',
  'shadowExitReason TEXT',
  'shadowPnlRupees REAL',
  // Quant SHADOW metrics — recorded on real trades to MEASURE the entry/exit
  // quality the doc calls out (late-chase, giveback, weak sector). Pure
  // observation: nothing here gates or changes a live entry/exit. Calibrate
  // thresholds from these on recorded days before any of them becomes a gate.
  // The entry* metrics are captured at FILL confirmation (applyEntryFill), not
  // at proposal — so approval-mode trades measure the moment the position
  // actually opened, not when the AI first proposed it (AT-review 2026-07-20).
  'entryObservedSpot REAL', // underlying spot at fill from the candle store (NOT a live tick — see age/fresh)
  'entrySpotAgeMs INTEGER', // how old that candle close was at capture (staleness)
  'entrySpotBucketTs INTEGER', // 5-min bucket start of the observed spot (audit: confirm it's the current bucket)
  'entrySpotFresh INTEGER', // 1 if the observed spot passed the STRICT entry-metric age gate; R/chg metrics are null when 0
  'entryChangePctOpen REAL', // % from the day's open at fill (late-chase signal)
  'entryProgressR REAL', // PLAN progress: (observedSpot − plannedEntry)/plannedRisk, signed (late-entry detection)
  'entryRemainingRewardR REAL', // (plannedTarget − observedSpot)/plannedRisk, signed
  'entryForwardRR REAL', // (storedTarget − observedSpot)/(observedSpot − storedStop): <1 = late chase
  'entryFreshSlSpot REAL', // stop a rebuild at fill would set (vs stored slSpot → drift)
  'entryFreshTargetSpot REAL', // target a rebuild at fill would set
  'entrySectorRank INTEGER', // pick's sector rank by OI-spurt RATE among scanned sectors (1 = most active); proposal-time
  'entrySectorCount INTEGER', // how many sectors were ranked this scan
  'entryInitialRiskPoints REAL', // PLANNED risk |plannedEntry − plannedStop| — the plan-progress denominator
  'entryObservedRiskPoints REAL', // POST-ENTRY risk |observedSpot − plannedStop| — the MFE/MAE denominator (measures from where the position actually opened)
  'shadowMfeR REAL', // max FAVORABLE excursion in R from the OBSERVED fill (candle high/low, observed risk)
  'shadowMaeR REAL', // max ADVERSE excursion in R from the OBSERVED fill (candle high/low, observed risk)
  'approvedMaxRiskPerLotRupees REAL', // per-lot ₹ risk ceiling in force when the order was gated (PR#18 review — the fill-breach check compares against THIS, not the current setting)
  'approvedEntryAskPremium REAL', // the ASK the gate sized this entry against (PR#18 re-review — pending/placing exposure reserves off this executable price, not the ltp/mid mark)
  'approvedStopValuePremium REAL', // option value modelled AT the chart stop when the gate approved (2026-10-09 — the fill-breach check measures fill − this)
  // Stretch at entry vs the stock's normal day (lib/tf-live/stretch.ts) — RECORDED
  // ONLY, never read by a gate; scripts/measure-stretch.ts reads option P&L by it.
  'entryRangeUsedAdr REAL', // today's range so far ÷ 10-day average daily range
  'entryFirstCandleAdr REAL', // 09:15 candle range ÷ average daily range
  'entryFromPrevClosePct REAL', // move from previous close in the trade direction, %
  'entryFromPrevCloseAdr REAL', // the same move in normal days — the "not chasing" gate's own metric
  'nearestListedExpiry TEXT',
  'expiryRolled INTEGER',
  'expiryRollReason TEXT',
  'expiryCalendarDte INTEGER',
  'masterSyncDate TEXT',
  // How the trade got in (lib/auto-trade/entry-kind.ts, 2026-12-01): 'breakout' | 'retest' | 'order-block';
  // NULL = not recorded (rows written before). Typed columns, not JSON, like every other auto_trades field:
  // SQL can filter/measure them (judging door 2 forward), and a row never holds an unparseable blob.
  'entryKind TEXT',
  // The zone of a retest / order-block entry (NULL for a breakout), as the scanner's item had it at entry.
  'entryZoneSide TEXT', // 'bullish' | 'bearish'
  'entryZoneLow REAL',
  'entryZoneHigh REAL',
  'entryZoneRule TEXT', // '3/3' | '3/2' (door 2); NULL for a retest — its item records no rule
  'entryZoneConfirmedAt TEXT', // HH:MM IST the zone was confirmed
  'entryTriggerCandleAt TEXT', // HH:MM IST of door 2's confirming candle / the retest's candle into the zone
  'entryZoneStopSpot REAL', // the plan's spot stop at entry = the zone's far edge (slSpot may tighten later)
];

/** Idempotent: ALTERs in every ADDED_TRADE_COLUMNS column auto_trades lacks and returns the names it added
 *  (empty on a re-run). Exported so scripts/verify-auto-trade-store.ts can prove the re-run is a no-op. */
export async function addMissingTradeColumns(): Promise<string[]> {
  const tradeColumns = (await prisma.$queryRawUnsafe(`PRAGMA table_info(auto_trades)`)) as { name: string }[];
  const existingTradeColumns = new Set(tradeColumns.map((c) => c.name));
  const added: string[] = [];
  for (const col of ADDED_TRADE_COLUMNS) {
    const name = col.split(' ')[0];
    if (existingTradeColumns.has(name)) continue;
    await prisma.$executeRawUnsafe(`ALTER TABLE auto_trades ADD COLUMN ${col}`);
    added.push(name);
  }
  return added;
}

let tablesReady = false;

/** Idempotent: creates the auto-trade tables and adds any missing columns.
 *  Exported so read-only reports (scripts/measure-stretch.ts) work on any DB. */
export async function ensureTables(): Promise<void> {
  if (tablesReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS auto_trades (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      date             TEXT NOT NULL,
      symbol           TEXT NOT NULL,
      direction        TEXT NOT NULL,
      optionType       TEXT NOT NULL,
      strike           REAL NOT NULL,
      expiryDate       TEXT NOT NULL,
      lotSize          INTEGER NOT NULL,
      lots             INTEGER NOT NULL,
      optSecurityId    TEXT NOT NULL,
      nearestListedExpiry TEXT,
      expiryRolled         INTEGER,
      expiryRollReason     TEXT,
      expiryCalendarDte    INTEGER,
      masterSyncDate       TEXT,
      mode             TEXT NOT NULL,
      broker           TEXT NOT NULL,
      status           TEXT NOT NULL,
      entrySpot        REAL NOT NULL,
      slSpot           REAL,
      targetSpot       REAL,
      entryPremium     REAL NOT NULL,
      slPremium        REAL NOT NULL,
      targetPremium    REAL NOT NULL,
      entryFillPremium REAL,
      exitFillPremium  REAL,
      exitReason       TEXT,
      aiReasonEntry    TEXT NOT NULL,
      aiReasonExit     TEXT,
      realizedPnlRupees REAL,
      proposedAt       TEXT NOT NULL,
      openedAt         TEXT,
      closedAt         TEXT,
      updatedAt        TEXT NOT NULL
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_auto_trades_date ON auto_trades(date)`);
  await addMissingTradeColumns();
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS auto_orders (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      tradeId       INTEGER NOT NULL,
      idemKey       TEXT NOT NULL UNIQUE,
      broker        TEXT NOT NULL,
      mode          TEXT NOT NULL,
      side          TEXT NOT NULL,
      qtyUnits      INTEGER NOT NULL,
      correlationId TEXT,
      brokerOrderId TEXT,
      status        TEXT NOT NULL,
      avgFillPrice  REAL,
      error         TEXT,
      reconcileAttempts INTEGER NOT NULL DEFAULT 0,
      lastReconciledAt TEXT,
      createdAt     TEXT NOT NULL,
      updatedAt     TEXT NOT NULL
    )
  `);
  const orderColumns = (await prisma.$queryRawUnsafe(`PRAGMA table_info(auto_orders)`)) as { name: string }[];
  const existingOrderColumns = new Set(orderColumns.map((c) => c.name));
  if (!existingOrderColumns.has('correlationId'))
    await prisma.$executeRawUnsafe(`ALTER TABLE auto_orders ADD COLUMN correlationId TEXT`);
  if (!existingOrderColumns.has('reconcileAttempts'))
    await prisma.$executeRawUnsafe(`ALTER TABLE auto_orders ADD COLUMN reconcileAttempts INTEGER NOT NULL DEFAULT 0`);
  if (!existingOrderColumns.has('lastReconciledAt'))
    await prisma.$executeRawUnsafe(`ALTER TABLE auto_orders ADD COLUMN lastReconciledAt TEXT`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_auto_orders_trade ON auto_orders(tradeId)`);
  await prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_auto_orders_broker_correlation
       ON auto_orders(broker, correlationId) WHERE correlationId IS NOT NULL`
  );
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS auto_decisions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      date             TEXT NOT NULL,
      at               TEXT NOT NULL,
      pass             TEXT NOT NULL,
      provider         TEXT,
      model            TEXT,
      summary          TEXT NOT NULL,
      toolTrace        TEXT NOT NULL DEFAULT '[]',
      promptTokens     INTEGER,
      completionTokens INTEGER
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_auto_decisions_date ON auto_decisions(date)`);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS auto_quote_snapshots (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      tradeId       INTEGER NOT NULL,
      date          TEXT NOT NULL,
      capturedAt    TEXT NOT NULL,
      source        TEXT NOT NULL,
      optSecurityId TEXT NOT NULL,
      ltp           REAL NOT NULL,
      priceSource   TEXT NOT NULL,
      bid           REAL,
      ask           REAL,
      spreadPct     REAL,
      slPremium     REAL NOT NULL,
      targetPremium REAL NOT NULL
    )
  `);
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_auto_quote_snapshots_trade_at ON auto_quote_snapshots(tradeId, capturedAt)`
  );
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_auto_quote_snapshots_date_at ON auto_quote_snapshots(date, capturedAt)`
  );
  // Size at the touch. Without it a retrospective target study cannot tell an
  // executable target from a 5-unit bid that merely printed the right price —
  // which is the whole reason this table exists. Additive for installs that
  // already created the table.
  for (const [column, decl] of [
    ['bidQty', 'REAL'],
    ['askQty', 'REAL'],
  ] as const) {
    try {
      await prisma.$executeRawUnsafe(`ALTER TABLE auto_quote_snapshots ADD COLUMN ${column} ${decl}`);
    } catch {
      // Already present — the only expected failure.
    }
  }
  tablesReady = true;
}

/**
 * Retention for the quote-snapshot audit trail: keep the newest
 * AUTO_QUOTE_SNAPSHOT_RETENTION_SESSIONS dates, matching the candle/rank policy.
 * The guard samples every 5 seconds per open position (~4,500 rows per trade per
 * session), so without this it becomes the fastest-growing table in the DB.
 */
export const AUTO_QUOTE_SNAPSHOT_RETENTION_SESSIONS = 20;

export async function pruneQuoteSnapshots(): Promise<number> {
  await ensureTables();
  return prisma.$executeRawUnsafe(
    `DELETE FROM auto_quote_snapshots WHERE date NOT IN (
       SELECT DISTINCT date FROM auto_quote_snapshots ORDER BY date DESC LIMIT ${AUTO_QUOTE_SNAPSHOT_RETENTION_SESSIONS}
     )`
  );
}

// ─── Trades ──────────────────────────────────────────────────────────────────

/** Statuses that consume a slot in the daily/lot/capital caps. rejected /
 *  expired / failed never held a position and never count. */
const COUNTED_STATUSES: TradeStatus[] = ['pending_approval', 'placing', 'open', 'closed'];

/** Statuses that block a SECOND entry attempt for the same symbol today.
 *  Terminal rejected / expired / failed attempts do not burn the daily cap,
 *  but still enforce the one-shot-per-symbol rule and prevent retry storms. */
const SYMBOL_LOCK_STATUSES: TradeStatus[] = [...COUNTED_STATUSES, 'rejected', 'expired', 'failed'];

export interface NewTrade {
  date: string;
  symbol: string;
  direction: 'bullish' | 'bearish';
  optionType: 'CE' | 'PE';
  strike: number;
  expiryDate: string;
  lotSize: number;
  lots: number;
  optSecurityId: string;
  nearestListedExpiry?: string | null;
  expiryRolled?: boolean | null;
  expiryRollReason?: OptionRollReason | null;
  expiryCalendarDte?: number | null;
  masterSyncDate?: string | null;
  mode: AutoTrade['mode'];
  broker: string;
  status: TradeStatus;
  entrySpot: number;
  slSpot: number | null;
  targetSpot: number | null;
  entryPremium: number;
  slPremium: number;
  targetPremium: number;
  aiReasonEntry: string;
  /** Per-lot ₹ risk ceiling the entry gate enforced (snapshotted at proposal so
   *  the post-fill breach check compares against the budget that approved it). */
  approvedMaxRiskPerLotRupees?: number | null;
  /** The ASK the gate sized this entry against — the executable price a market
   *  BUY lifts. Pending/placing exposure reserves off this, not the ltp/mid mark. */
  approvedEntryAskPremium?: number | null;
  /** Option value modelled at the chart stop when the gate approved. */
  approvedStopValuePremium?: number | null;
  /** Stretch at entry vs the stock's normal day — recorded only, never a gate. */
  entryRangeUsedAdr?: number | null;
  entryFirstCandleAdr?: number | null;
  entryFromPrevClosePct?: number | null;
  entryFromPrevCloseAdr?: number | null;
  /** Proposal-time SHADOW context (sector activity rank among scanned sectors) —
   *  written in the insert so it costs no extra round-trip before placement. */
  entrySectorRank?: number | null;
  entrySectorCount?: number | null;
  /** How the pick qualified and, for a retest / order-block entry, its zone (entry-kind.ts). Omitted = NULL. */
  entryKind?: EntryKind | null;
  entryZone?: EntryZone | null;
  /** Hard capital cap (₹) to enforce ATOMICALLY at insert: the row is only
   *  created if the reserved premium across all risk-bearing rows for the date,
   *  PLUS this row's own ask-based cost, stays within it. Omit to skip the cap
   *  (tests / non-cap callers). The gate pre-checks the cap too, but only this
   *  makes it race-proof against a concurrent approval (PR#18 re-review). */
  maxCapitalRupees?: number | null;
}

/** Reserved premium ₹ across risk-bearing rows for a date, at the executable
 *  (ask) basis — the exact SUM getExposure() reports. Inlined into the mutating
 *  INSERT/UPDATE so the cap check and the reservation write are ONE atomic
 *  statement (SQLite serializes single statements across awaits AND processes),
 *  which is what makes concurrent approvals unable to jointly breach the cap.
 *  `?` placeholders: the date, then (when excludeSelf) the id to exclude. */
const RESERVED_CAPITAL_SUM = (excludeSelf: boolean): string =>
  `(SELECT COALESCE(SUM(COALESCE(entryFillPremium, approvedEntryAskPremium, entryPremium) * lotSize * lots), 0)
      FROM auto_trades
     WHERE date = ? AND status IN ('open', 'placing', 'pending_approval')${excludeSelf ? ' AND id <> ?' : ''})`;

/** A capital cap large enough to be a no-op when a caller opts out of the check. */
const UNCAPPED = Number.MAX_SAFE_INTEGER;

export async function insertTrade(t: NewTrade): Promise<number | null> {
  await ensureTables();
  const now = new Date().toISOString();
  const rows = (await prisma.$queryRawUnsafe(
    `INSERT INTO auto_trades (
       date, symbol, direction, optionType, strike, expiryDate, lotSize, lots,
       optSecurityId, nearestListedExpiry, expiryRolled, expiryRollReason, expiryCalendarDte,
       masterSyncDate, mode, broker, status, entrySpot, slSpot, targetSpot,
       entryPremium, slPremium, targetPremium, aiReasonEntry,
       approvedMaxRiskPerLotRupees, approvedEntryAskPremium, approvedStopValuePremium, entrySectorRank, entrySectorCount,
       entryRangeUsedAdr, entryFirstCandleAdr, entryFromPrevClosePct, entryFromPrevCloseAdr,
       entryKind, entryZoneSide, entryZoneLow, entryZoneHigh, entryZoneRule, entryZoneConfirmedAt,
       entryTriggerCandleAt, entryZoneStopSpot, proposedAt, updatedAt
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM auto_trades
        WHERE date = ? AND symbol = ?
          AND status IN ('${SYMBOL_LOCK_STATUSES.join("','")}')
     )
       AND (${RESERVED_CAPITAL_SUM(false)} + (COALESCE(?, ?) * ? * ?)) <= ?
     RETURNING id`,
    t.date,
    t.symbol,
    t.direction,
    t.optionType,
    t.strike,
    t.expiryDate,
    t.lotSize,
    t.lots,
    t.optSecurityId,
    t.nearestListedExpiry ?? null,
    t.expiryRolled == null ? null : t.expiryRolled ? 1 : 0,
    t.expiryRollReason ?? null,
    t.expiryCalendarDte ?? null,
    t.masterSyncDate ?? null,
    t.mode,
    t.broker,
    t.status,
    t.entrySpot,
    t.slSpot,
    t.targetSpot,
    t.entryPremium,
    t.slPremium,
    t.targetPremium,
    t.aiReasonEntry,
    t.approvedMaxRiskPerLotRupees ?? null,
    t.approvedEntryAskPremium ?? null,
    t.approvedStopValuePremium ?? null,
    t.entrySectorRank ?? null,
    t.entrySectorCount ?? null,
    t.entryRangeUsedAdr ?? null,
    t.entryFirstCandleAdr ?? null,
    t.entryFromPrevClosePct ?? null,
    t.entryFromPrevCloseAdr ?? null,
    t.entryKind ?? null,
    t.entryZone?.side ?? null,
    t.entryZone?.zoneLow ?? null,
    t.entryZone?.zoneHigh ?? null,
    t.entryZone?.rule ?? null,
    t.entryZone?.zoneConfirmedAt ?? null,
    t.entryZone?.triggerCandleAt ?? null,
    t.entryZone?.stopSpot ?? null,
    now,
    now,
    t.date,
    t.symbol,
    // Atomic capital-cap guard: reserved (this date, all risk-bearing rows) +
    // this row's OWN ask-based cost must stay within the cap. Reserve off the
    // ask (approvedEntryAskPremium), falling back to the entry mark.
    t.date,
    t.approvedEntryAskPremium ?? null,
    t.entryPremium,
    t.lotSize,
    t.lots,
    t.maxCapitalRupees ?? UNCAPPED
  )) as { id: number | bigint }[];
  return rows[0] == null ? null : Number(rows[0].id);
}

/** Allowlisted patchable columns — updateTrade rejects anything else. */
const TRADE_PATCH_COLUMNS = new Set([
  'status',
  'slSpot',
  'slPremium',
  'targetPremium',
  'entryFillPremium',
  'exitFillPremium',
  'exitReason',
  'aiReasonExit',
  'realizedPnlRupees',
  'openedAt',
  'closedAt',
]);

export async function updateTrade(
  id: number,
  patch: Partial<
    Pick<
      AutoTrade,
      | 'status'
      | 'slSpot'
      | 'slPremium'
      | 'targetPremium'
      | 'entryFillPremium'
      | 'exitFillPremium'
      | 'exitReason'
      | 'aiReasonExit'
      | 'realizedPnlRupees'
      | 'openedAt'
      | 'closedAt'
    >
  >
): Promise<void> {
  await ensureTables();
  const keys = Object.keys(patch).filter((k) => TRADE_PATCH_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch as Record<string, unknown>)[k] as string | number | null);
  await prisma.$executeRawUnsafe(
    `UPDATE auto_trades SET ${sets}, updatedAt = ? WHERE id = ?`,
    ...values,
    new Date().toISOString(),
    id
  );
}

/** Quant SHADOW columns writable after insert (allowlisted). Written best-effort
 *  at FILL confirmation; a failure here must never affect the trade. Pure
 *  measurement — none of these fields gates or alters a live entry/exit. */
const ENTRY_QUANT_COLUMNS = new Set([
  'entryObservedSpot',
  'entrySpotAgeMs',
  'entrySpotBucketTs',
  'entrySpotFresh',
  'entryChangePctOpen',
  'entryProgressR',
  'entryRemainingRewardR',
  'entryForwardRR',
  'entryFreshSlSpot',
  'entryFreshTargetSpot',
  'entrySectorRank',
  'entrySectorCount',
  'entryInitialRiskPoints',
  'entryObservedRiskPoints',
]);

export async function recordEntryQuant(
  id: number,
  metrics: Partial<
    Pick<
      AutoTrade,
      | 'entryObservedSpot'
      | 'entrySpotAgeMs'
      | 'entrySpotBucketTs'
      | 'entrySpotFresh'
      | 'entryChangePctOpen'
      | 'entryProgressR'
      | 'entryRemainingRewardR'
      | 'entryForwardRR'
      | 'entryFreshSlSpot'
      | 'entryFreshTargetSpot'
      | 'entrySectorRank'
      | 'entrySectorCount'
      | 'entryInitialRiskPoints'
      | 'entryObservedRiskPoints'
    >
  >
): Promise<void> {
  await ensureTables();
  const keys = Object.keys(metrics).filter(
    (k) => ENTRY_QUANT_COLUMNS.has(k) && (metrics as Record<string, unknown>)[k] != null
  );
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  // entrySpotFresh is a boolean in the type but an INTEGER column → coerce.
  const values = keys.map((k) => {
    const v = (metrics as Record<string, unknown>)[k];
    return (typeof v === 'boolean' ? (v ? 1 : 0) : v) as number;
  });
  await prisma.$executeRawUnsafe(`UPDATE auto_trades SET ${sets} WHERE id = ?`, ...values, id);
}

/** Update the running max favorable / adverse excursion (in spot-R) for an open
 *  trade. Monotonic: mfeR only rises, maeR only falls. Guard-driven SHADOW
 *  measurement of giveback — never triggers an exit or moves a stop. */
export async function updateShadowExcursion(id: number, mfeR: number | null, maeR: number | null): Promise<void> {
  await ensureTables();
  if (mfeR == null && maeR == null) return;
  const parts: string[] = [];
  const values: number[] = [];
  if (mfeR != null) {
    parts.push('shadowMfeR = MAX(COALESCE(shadowMfeR, -1e9), ?)');
    values.push(mfeR);
  }
  if (maeR != null) {
    parts.push('shadowMaeR = MIN(COALESCE(shadowMaeR, 1e9), ?)');
    values.push(maeR);
  }
  await prisma.$executeRawUnsafe(`UPDATE auto_trades SET ${parts.join(', ')} WHERE id = ?`, ...values, id);
}

/** Atomic lifecycle transition. Exactly one concurrent caller can own a
 * pending approval or other state hand-off. */
export async function transitionTradeStatus(
  id: number,
  expected: TradeStatus,
  next: TradeStatus,
  exitReason: string | null = null
): Promise<boolean> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `UPDATE auto_trades
       SET status = ?, exitReason = COALESCE(?, exitReason), updatedAt = ?
     WHERE id = ? AND status = ?
     RETURNING id`,
    next,
    exitReason,
    new Date().toISOString(),
    id,
    expected
  )) as { id: number | bigint }[];
  return rows.length === 1;
}

/**
 * Claim a pending approval for placement AND re-snapshot the risk policy the
 * APPROVAL gate enforced, in one conditional UPDATE (PR#18 re-review).
 *
 * The proposal recorded the ceiling/ask in force when the AI first proposed;
 * approval re-gates minutes later against fresh settings and a fresh quote, so
 * the fill-breach check and exposure reservation must compare against THOSE, not
 * the stale proposal-time values. Doing it inside the `pending_approval →
 * placing` transition means two approval clicks cannot both win, and the refresh
 * cannot land on a row another pass already moved on. Returns true only for the
 * single caller that won the transition.
 */
export async function claimApprovalForPlacement(
  id: number,
  approved: {
    maxRiskPerLotRupees: number | null;
    entryAskPremium: number | null;
    /** Option value modelled at the chart stop by the APPROVAL-time gate. */
    stopValuePremium?: number | null;
    /** Hard capital cap enforced atomically: the claim is refused if reserved
     *  capital across OTHER risk-bearing rows for the date, plus this trade's
     *  fresh ask cost, would exceed it — closing the concurrent-approval race
     *  (PR#18 re-review). */
    maxCapitalRupees: number | null;
    date: string;
  }
): Promise<boolean> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `UPDATE auto_trades
       SET status = 'placing',
           approvedMaxRiskPerLotRupees = ?,
           approvedEntryAskPremium = ?,
           approvedStopValuePremium = ?,
           updatedAt = ?
     WHERE id = ? AND status = 'pending_approval'
       AND (${RESERVED_CAPITAL_SUM(true)} + (COALESCE(?, entryPremium) * lotSize * lots)) <= ?
     RETURNING id`,
    approved.maxRiskPerLotRupees,
    approved.entryAskPremium,
    approved.stopValuePremium ?? null,
    new Date().toISOString(),
    id,
    approved.date, // RESERVED_CAPITAL_SUM date
    id, // RESERVED_CAPITAL_SUM exclude-self
    approved.entryAskPremium, // this trade's fresh ask (falls back to entryPremium column)
    approved.maxCapitalRupees ?? UNCAPPED
  )) as { id: number | bigint }[];
  return rows.length === 1;
}

function rowToTrade(row: Record<string, unknown>): AutoTrade {
  // The zone columns are served as ONE `entryZone` object (or null), not as loose fields.
  const {
    entryZoneSide: _side,
    entryZoneLow: _low,
    entryZoneHigh: _high,
    entryZoneRule: _rule,
    entryZoneConfirmedAt: _confirmedAt,
    entryTriggerCandleAt: _triggerAt,
    entryZoneStopSpot: _stopSpot,
    ...r
  } = row;
  void [_side, _low, _high, _rule, _confirmedAt, _triggerAt, _stopSpot];
  return {
    ...(r as unknown as AutoTrade),
    ...entryKindFromRow(row),
    id: Number(r.id),
    strike: Number(r.strike),
    lotSize: Number(r.lotSize),
    lots: Number(r.lots),
    nearestListedExpiry: r.nearestListedExpiry == null ? null : String(r.nearestListedExpiry),
    expiryRolled: r.expiryRolled == null ? null : Number(r.expiryRolled) === 1,
    expiryRollReason: parseOptionRollReason(r.expiryRollReason),
    expiryCalendarDte: r.expiryCalendarDte == null ? null : Number(r.expiryCalendarDte),
    masterSyncDate: r.masterSyncDate == null ? null : String(r.masterSyncDate),
    entrySpot: Number(r.entrySpot),
    slSpot: r.slSpot == null ? null : Number(r.slSpot),
    targetSpot: r.targetSpot == null ? null : Number(r.targetSpot),
    entryPremium: Number(r.entryPremium),
    slPremium: Number(r.slPremium),
    targetPremium: Number(r.targetPremium),
    approvedMaxRiskPerLotRupees: r.approvedMaxRiskPerLotRupees == null ? null : Number(r.approvedMaxRiskPerLotRupees),
    approvedEntryAskPremium: r.approvedEntryAskPremium == null ? null : Number(r.approvedEntryAskPremium),
    approvedStopValuePremium: r.approvedStopValuePremium == null ? null : Number(r.approvedStopValuePremium),
    entryRangeUsedAdr: r.entryRangeUsedAdr == null ? null : Number(r.entryRangeUsedAdr),
    entryFirstCandleAdr: r.entryFirstCandleAdr == null ? null : Number(r.entryFirstCandleAdr),
    entryFromPrevClosePct: r.entryFromPrevClosePct == null ? null : Number(r.entryFromPrevClosePct),
    entryFromPrevCloseAdr: r.entryFromPrevCloseAdr == null ? null : Number(r.entryFromPrevCloseAdr),
    entryFillPremium: r.entryFillPremium == null ? null : Number(r.entryFillPremium),
    exitFillPremium: r.exitFillPremium == null ? null : Number(r.exitFillPremium),
    realizedPnlRupees: r.realizedPnlRupees == null ? null : Number(r.realizedPnlRupees),
    shadowEntryPremium: r.shadowEntryPremium == null ? null : Number(r.shadowEntryPremium),
    shadowExitPremium: r.shadowExitPremium == null ? null : Number(r.shadowExitPremium),
    shadowExitReason: r.shadowExitReason == null ? null : String(r.shadowExitReason),
    shadowPnlRupees: r.shadowPnlRupees == null ? null : Number(r.shadowPnlRupees),
    entryObservedSpot: r.entryObservedSpot == null ? null : Number(r.entryObservedSpot),
    entrySpotAgeMs: r.entrySpotAgeMs == null ? null : Number(r.entrySpotAgeMs),
    entrySpotBucketTs: r.entrySpotBucketTs == null ? null : Number(r.entrySpotBucketTs),
    entrySpotFresh: r.entrySpotFresh == null ? null : Number(r.entrySpotFresh) === 1,
    entryChangePctOpen: r.entryChangePctOpen == null ? null : Number(r.entryChangePctOpen),
    entryProgressR: r.entryProgressR == null ? null : Number(r.entryProgressR),
    entryRemainingRewardR: r.entryRemainingRewardR == null ? null : Number(r.entryRemainingRewardR),
    entryForwardRR: r.entryForwardRR == null ? null : Number(r.entryForwardRR),
    entryFreshSlSpot: r.entryFreshSlSpot == null ? null : Number(r.entryFreshSlSpot),
    entryFreshTargetSpot: r.entryFreshTargetSpot == null ? null : Number(r.entryFreshTargetSpot),
    entrySectorRank: r.entrySectorRank == null ? null : Number(r.entrySectorRank),
    entrySectorCount: r.entrySectorCount == null ? null : Number(r.entrySectorCount),
    entryInitialRiskPoints: r.entryInitialRiskPoints == null ? null : Number(r.entryInitialRiskPoints),
    entryObservedRiskPoints: r.entryObservedRiskPoints == null ? null : Number(r.entryObservedRiskPoints),
    shadowMfeR: r.shadowMfeR == null ? null : Number(r.shadowMfeR),
    shadowMaeR: r.shadowMaeR == null ? null : Number(r.shadowMaeR),
  };
}

export async function getTrade(id: number): Promise<AutoTrade | null> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(`SELECT * FROM auto_trades WHERE id = ?`, id)) as Record<
    string,
    unknown
  >[];
  return rows.length > 0 ? rowToTrade(rows[0]) : null;
}

export async function getTradesByDate(date: string): Promise<AutoTrade[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_trades WHERE date = ? ORDER BY id DESC`,
    date
  )) as Record<string, unknown>[];
  return rows.map(rowToTrade);
}

/** Distinct dates that have at least one auto-trade, newest first — the date
 *  dropdown for the EOD history page. Read-only. */
export async function getAutoTradeDates(): Promise<string[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(`SELECT DISTINCT date FROM auto_trades ORDER BY date DESC`)) as {
    date: string;
  }[];
  return rows.map((r) => r.date);
}

export async function getOpenTrades(): Promise<AutoTrade[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_trades WHERE status = 'open' ORDER BY id ASC`
  )) as Record<string, unknown>[];
  return rows.map(rowToTrade);
}

/** Positions plus entries whose broker state is unresolved. Used for priority
 * candles and operational visibility; only `open` rows may be sold. */
export async function getRiskBearingTrades(): Promise<AutoTrade[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_trades WHERE status IN ('placing', 'open') ORDER BY id ASC`
  )) as Record<string, unknown>[];
  return rows.map(rowToTrade);
}

export async function getPendingApprovals(date: string): Promise<AutoTrade[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_trades WHERE date = ? AND status = 'pending_approval' ORDER BY id ASC`,
    date
  )) as Record<string, unknown>[];
  return rows.map(rowToTrade);
}

/** Entries that consume the daily cap (pending counts — it reserves a slot). */
export async function countEntriesToday(date: string): Promise<number> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(*) AS n FROM auto_trades WHERE date = ? AND status IN ('${COUNTED_STATUSES.join("','")}')`,
    date
  )) as { n: number | bigint }[];
  return Number(rows[0]?.n ?? 0);
}

/** True when the symbol already consumed a slot today (no re-entry rule). */
export async function symbolTradedToday(date: string, symbol: string): Promise<boolean> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT 1 FROM auto_trades WHERE date = ? AND symbol = ? AND status IN ('${SYMBOL_LOCK_STATUSES.join("','")}') LIMIT 1`,
    date,
    symbol
  )) as unknown[];
  return rows.length > 0;
}

/** Lots + premium ₹ reserved by pending, placing, and filled positions.
 *
 * Reservation price precedence (PR#18 re-review): the ACTUAL fill once known,
 * else the ASK the gate sized against (`approvedEntryAskPremium` — what a market
 * BUY actually lifts), else the ltp/mid mark as a last resort for rows written
 * before that column. Reserving a pending/placing row at the mark UNDER-reserved
 * — the mark is below the ask — so `maxCapitalRupees` was not a true hard cap
 * while an order sat unresolved. The ask basis makes it one. */
export async function getExposure(date: string): Promise<{ openLots: number; deployedRupees: number }> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT
       COALESCE(SUM(lots), 0) AS lots,
       COALESCE(SUM(COALESCE(entryFillPremium, approvedEntryAskPremium, entryPremium) * lotSize * lots), 0) AS rupees
     FROM auto_trades WHERE date = ? AND status IN ('open', 'placing', 'pending_approval')`,
    date
  )) as { lots: number | bigint; rupees: number }[];
  return {
    openLots: Number(rows[0]?.lots ?? 0),
    deployedRupees: Math.round(Number(rows[0]?.rupees ?? 0)),
  };
}

/** Realized P&L booked today (closed trades with both fills known). */
export async function dailyRealizedPnl(date: string): Promise<number> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT COALESCE(SUM(realizedPnlRupees), 0) AS pnl FROM auto_trades
      WHERE date = ? AND status = 'closed' AND realizedPnlRupees IS NOT NULL`,
    date
  )) as { pnl: number }[];
  return Math.round(Number(rows[0]?.pnl ?? 0));
}

// ─── Orders ──────────────────────────────────────────────────────────────────

export type NewAutoQuoteSnapshot = Omit<AutoQuoteSnapshot, 'id'>;

/** Persist one quote batch in a single SQLite statement. Callers invoke this
 * after protective exit submission and catch failures: retaining evidence is
 * important, but it must never add latency to or break a stop/target. */
export async function insertQuoteSnapshots(rows: readonly NewAutoQuoteSnapshot[]): Promise<void> {
  if (rows.length === 0) return;
  await ensureTables();
  const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  const values = rows.flatMap((row) => [
    row.tradeId,
    row.date,
    row.capturedAt,
    row.source,
    row.optSecurityId,
    row.ltp,
    row.priceSource,
    row.bid,
    row.ask,
    row.bidQty ?? null,
    row.askQty ?? null,
    row.spreadPct,
    row.slPremium,
    row.targetPremium,
  ]);
  await prisma.$executeRawUnsafe(
    `INSERT INTO auto_quote_snapshots
       (tradeId, date, capturedAt, source, optSecurityId, ltp, priceSource,
        bid, ask, bidQty, askQty, spreadPct, slPremium, targetPremium)
     VALUES ${placeholders}`,
    ...values
  );
}

/** Readback used by diagnostics/tests and future per-trade audit pages. */
export async function getQuoteSnapshotsForTrade(tradeId: number): Promise<AutoQuoteSnapshot[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_quote_snapshots WHERE tradeId = ? ORDER BY capturedAt, id`,
    tradeId
  )) as Record<string, unknown>[];
  return rows.map((row) => ({
    ...(row as unknown as AutoQuoteSnapshot),
    id: Number(row.id),
    tradeId: Number(row.tradeId),
    ltp: Number(row.ltp),
    bid: row.bid == null ? null : Number(row.bid),
    ask: row.ask == null ? null : Number(row.ask),
    spreadPct: row.spreadPct == null ? null : Number(row.spreadPct),
    slPremium: Number(row.slPremium),
    targetPremium: Number(row.targetPremium),
  }));
}

export async function insertOrder(o: {
  tradeId: number;
  idemKey: string;
  broker: string;
  mode: AutoTrade['mode'];
  side: AutoOrder['side'];
  qtyUnits: number;
  correlationId: string | null;
  brokerOrderId: string | null;
  status: OrderStatus;
  avgFillPrice: number | null;
  error: string | null;
}): Promise<number> {
  await ensureTables();
  const now = new Date().toISOString();
  await prisma.$executeRawUnsafe(
    `INSERT INTO auto_orders (tradeId, idemKey, broker, mode, side, qtyUnits, correlationId, brokerOrderId, status, avgFillPrice, error, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    o.tradeId,
    o.idemKey,
    o.broker,
    o.mode,
    o.side,
    o.qtyUnits,
    o.correlationId,
    o.brokerOrderId,
    o.status,
    o.avgFillPrice,
    o.error,
    now,
    now
  );
  const rows = (await prisma.$queryRawUnsafe(`SELECT last_insert_rowid() AS id`)) as { id: number | bigint }[];
  return Number(rows[0]?.id ?? 0);
}

/** Atomically claim a BUY order. A duplicate idemKey or broker correlation ID
 * returns null and never reaches the broker. */
export async function claimEntryOrder(o: Parameters<typeof insertOrder>[0]): Promise<number | null> {
  await ensureTables();
  const now = new Date().toISOString();
  const rows = (await prisma.$queryRawUnsafe(
    `INSERT INTO auto_orders
       (tradeId, idemKey, broker, mode, side, qtyUnits, correlationId,
        brokerOrderId, status, avgFillPrice, error, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    o.tradeId,
    o.idemKey,
    o.broker,
    o.mode,
    o.side,
    o.qtyUnits,
    o.correlationId,
    o.brokerOrderId,
    o.status,
    o.avgFillPrice,
    o.error,
    now,
    now
  )) as { id: number | bigint }[];
  return rows[0] == null ? null : Number(rows[0].id);
}

/**
 * Atomically claim the next SELL attempt for a trade.
 *
 * Exit retries need a new idempotency key after a rejected/cancelled order,
 * while concurrent guard/AI callers must never both reach the broker.
 *
 * The correlationId MUST be persisted inside the claim INSERT itself: a crash
 * between the claim and the broker POST used to leave a `sent` order with no
 * tag — unrecoverable from the order book and permanently blocking every
 * future exit attempt. The attempt number is read first so the idemKey (and
 * its derived correlationId) is known before the insert; a concurrent claim
 * that lands in between produces the same numbered key and loses on the
 * UNIQUE constraint (ON CONFLICT DO NOTHING), so at most one caller gets a row.
 */
export async function claimExitOrder(o: {
  tradeId: number;
  idemKeyBase: string;
  broker: string;
  mode: AutoTrade['mode'];
  qtyUnits: number;
}): Promise<{ id: number; idemKey: string; correlationId: string } | null> {
  await ensureTables();
  const now = new Date().toISOString();
  const countRows = (await prisma.$queryRawUnsafe(
    `SELECT COUNT(*) AS n FROM auto_orders WHERE tradeId = ? AND side = 'SELL'`,
    o.tradeId
  )) as { n: number | bigint }[];
  const idemKey = `${o.idemKeyBase}:attempt:${Number(countRows[0]?.n ?? 0) + 1}`;
  const correlationId = correlationIdForOrder(idemKey);
  const rows = (await prisma.$queryRawUnsafe(
    `INSERT INTO auto_orders
       (tradeId, idemKey, broker, mode, side, qtyUnits, correlationId, brokerOrderId, status, avgFillPrice, error, createdAt, updatedAt)
     SELECT ?, ?, ?, ?, 'SELL', ?, ?, NULL, 'sent', NULL, NULL, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM auto_orders
        WHERE tradeId = ? AND side = 'SELL' AND status NOT IN ('rejected', 'cancelled')
     )
     ON CONFLICT DO NOTHING
     RETURNING id, idemKey, correlationId`,
    o.tradeId,
    idemKey,
    o.broker,
    o.mode,
    o.qtyUnits,
    correlationId,
    now,
    now,
    o.tradeId
  )) as { id: number | bigint; idemKey: string; correlationId: string }[];
  const row = rows[0];
  return row ? { id: Number(row.id), idemKey: row.idemKey, correlationId: row.correlationId } : null;
}

export async function updateOrder(
  id: number,
  patch: {
    correlationId?: string | null;
    brokerOrderId?: string | null;
    status?: OrderStatus;
    avgFillPrice?: number | null;
    error?: string | null;
    lastReconciledAt?: string | null;
  }
): Promise<void> {
  await ensureTables();
  const allowed = new Set(['brokerOrderId', 'status', 'avgFillPrice', 'error']);
  allowed.add('correlationId');
  allowed.add('lastReconciledAt');
  const keys = Object.keys(patch).filter((k) => allowed.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch as Record<string, unknown>)[k] as string | number | null);
  await prisma.$executeRawUnsafe(
    `UPDATE auto_orders SET ${sets}, updatedAt = ? WHERE id = ?`,
    ...values,
    new Date().toISOString(),
    id
  );
}

/** Stamp one reconciliation attempt without resetting the order's creation
 * time (createdAt is the pending-order SLA anchor). */
export async function markOrderReconciled(id: number, error?: string | null): Promise<void> {
  await ensureTables();
  await prisma.$executeRawUnsafe(
    `UPDATE auto_orders
       SET reconcileAttempts = reconcileAttempts + 1,
           lastReconciledAt = ?,
           error = COALESCE(?, error),
           updatedAt = ?
     WHERE id = ?`,
    new Date().toISOString(),
    error ?? null,
    new Date().toISOString(),
    id
  );
}

/** True when an order for this idempotency key already exists and is not in a
 *  terminal-failure state — the caller must NOT place again. */
export async function orderExistsForKey(idemKey: string): Promise<boolean> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT 1 FROM auto_orders WHERE idemKey = ? AND status NOT IN ('rejected', 'cancelled') LIMIT 1`,
    idemKey
  )) as unknown[];
  return rows.length > 0;
}

/** Orders sent to a live broker whose fill state is still unresolved. */
export async function getUnresolvedOrders(): Promise<AutoOrder[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_orders WHERE status IN ('sent', 'unknown') ORDER BY id ASC`
  )) as Record<string, unknown>[];
  return rows.map((r) => ({
    ...(r as unknown as AutoOrder),
    id: Number(r.id),
    tradeId: Number(r.tradeId),
    qtyUnits: Number(r.qtyUnits),
    avgFillPrice: r.avgFillPrice == null ? null : Number(r.avgFillPrice),
    reconcileAttempts: Number(r.reconcileAttempts ?? 0),
    lastReconciledAt: r.lastReconciledAt == null ? null : String(r.lastReconciledAt),
  }));
}

export async function getOrdersForTrade(tradeId: number): Promise<AutoOrder[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_orders WHERE tradeId = ? ORDER BY id ASC`,
    tradeId
  )) as Record<string, unknown>[];
  return rows.map((r) => ({
    ...(r as unknown as AutoOrder),
    id: Number(r.id),
    tradeId: Number(r.tradeId),
    qtyUnits: Number(r.qtyUnits),
    avgFillPrice: r.avgFillPrice == null ? null : Number(r.avgFillPrice),
    reconcileAttempts: Number(r.reconcileAttempts ?? 0),
    lastReconciledAt: r.lastReconciledAt == null ? null : String(r.lastReconciledAt),
  }));
}

// ─── Decisions (append-only audit) ───────────────────────────────────────────

export async function insertDecision(d: {
  date: string;
  pass: AutoDecision['pass'];
  provider: string | null;
  model: string | null;
  summary: string;
  toolTrace: ToolTraceEntry[];
  promptTokens: number | null;
  completionTokens: number | null;
}): Promise<void> {
  await ensureTables();
  await prisma.$executeRawUnsafe(
    `INSERT INTO auto_decisions (date, at, pass, provider, model, summary, toolTrace, promptTokens, completionTokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    d.date,
    new Date().toISOString(),
    d.pass,
    d.provider,
    d.model,
    d.summary,
    JSON.stringify(d.toolTrace),
    d.promptTokens,
    d.completionTokens
  );
}

export async function getDecisions(date: string, limit = 30): Promise<AutoDecision[]> {
  await ensureTables();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT * FROM auto_decisions WHERE date = ? ORDER BY id DESC LIMIT ?`,
    date,
    limit
  )) as Record<string, unknown>[];
  return rows.map((r) => ({
    ...(r as unknown as AutoDecision),
    id: Number(r.id),
    promptTokens: r.promptTokens == null ? null : Number(r.promptTokens),
    completionTokens: r.completionTokens == null ? null : Number(r.completionTokens),
  }));
}
