/**
 * Gate log — what each entry check said about EVERY TF top-N stock at every scan.
 *
 * Why (2026-12-10 research, scripts/research-gate-checkpoints.ts): every graded trade already passed all the
 * checks, so no check can be judged from trades alone, and rebuilding the check states from history was only
 * possible for ~11 sessions because price candles are kept for a few stocks a day. This table records the checks
 * exactly as the live scanner saw them — the inputs behind each one and whether the stock was picked — so each
 * check can later be paired with what the stock went on to do, using the candles that already exist.
 *
 * RECORDING ONLY. Nothing reads this table to decide a trade. A failure here is logged and swallowed: it must never
 * delay or block a scan. One row per (date, 5-min bucket, stock); a later scan inside the same bucket overwrites.
 */
import { prisma } from '@/lib/db';
import { GATE_ORDER, gateStrip, type GateStrip } from '@/lib/tf-live/board-view';
import type { TfRunnerAt } from '@/lib/tf-live/race';
import { LIVE_TF_SELECTOR_CONFIG, type TfSymbolContext } from '@/lib/tf-live/selector';

const TAG = '[GateLog]';
const BUCKET_SEC = 300;

export interface GateLogRow {
  date: string;
  bucketTs: number;
  scanMin: number;
  symbol: string;
  side: 'CE' | 'PE';
  rank: number;
  tfR: number;
  deltaR: number | null;
  pctChange: number | null;
  /** Check states, in GATE_ORDER: 1 = pass, 0 = fail, null = no reading. */
  gates: Record<keyof GateStrip, 0 | 1 | null>;
  /** Raw inputs behind the threshold checks. */
  poolCr: number | null;
  sinceEntryPct: number | null;
  dayMovePct: number | null;
  firstCandleAdr: number | null;
  fromPrevCloseAdr: number | null;
  ltp: number | null;
  /** Door 1 (all nine checks) picked it this scan. */
  picked: 0 | 1;
  /** Door 2's eligibility (order-block door, chart-timing checks off) held this scan. */
  door2Eligible: 0 | 1;
  /** Enrichment (audit 2026-12-22): board age + deltaR span + door/kind, so
   *  gate tuning can separate stale-input passes from real ones. */
  boardAgeMin: number | null;
  deltaRSpanMin: number | null;
  door: string | null;
  entryKind: string | null;
}

const bit = (v: boolean | null): 0 | 1 | null => (v == null ? null : v ? 1 : 0);

/** PURE — one row per runner, from exactly what the selector was handed. */
export function buildGateRows(input: {
  date: string;
  nowMs: number;
  runners: readonly TfRunnerAt[];
  context: ReadonlyMap<string, TfSymbolContext>;
  ltpBySymbol: ReadonlyMap<string, number | null>;
  picked: ReadonlySet<string>;
  door2Eligible: ReadonlySet<string>;
  boardAgeMin?: number | null;
  entryKindBySymbol?: ReadonlyMap<string, string | null>;
}): GateLogRow[] {
  const bucketTs = Math.floor(input.nowMs / 1000 / BUCKET_SEC) * BUCKET_SEC;
  const istParts = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(
    new Date(input.nowMs)
  );
  const get = (t: string) => Number(istParts.find((p) => p.type === t)?.value ?? 0);
  const scanMin = get('hour') * 60 + get('minute');
  return input.runners.map((r) => {
    const ctx = input.context.get(r.symbol);
    const strip = gateStrip(r.deltaR, r.pctChange, ctx, LIVE_TF_SELECTOR_CONFIG, { rFactorNow: r.rFactorNow, minuteIST: scanMin });
    const gates = Object.fromEntries(GATE_ORDER.map((k) => [k, bit(strip[k])])) as GateLogRow['gates'];
    return {
      date: input.date,
      bucketTs,
      scanMin,
      symbol: r.symbol,
      side: (r.pctChange ?? 0) > 0 ? 'CE' : 'PE',
      rank: r.rankNow,
      tfR: r.rFactorNow,
      deltaR: r.deltaR,
      pctChange: r.pctChange,
      gates,
      poolCr: ctx?.premValueCr ?? null,
      sinceEntryPct: ctx?.sinceEntryPct ?? null,
      dayMovePct: ctx?.dayMovePct ?? null,
      firstCandleAdr: ctx?.stretch?.firstCandle ?? null,
      fromPrevCloseAdr: ctx?.stretch?.fromPrevCloseAdr ?? null,
      ltp: input.ltpBySymbol.get(r.symbol) ?? null,
      picked: input.picked.has(r.symbol) ? 1 : 0,
      door2Eligible: input.door2Eligible.has(r.symbol) ? 1 : 0,
      boardAgeMin: input.boardAgeMin ?? null,
      deltaRSpanMin: r.deltaRSpanMin ?? null,
      door: input.picked.has(r.symbol) ? 'breakout' : input.door2Eligible.has(r.symbol) ? 'order-block' : null,
      entryKind: input.entryKindBySymbol?.get(r.symbol) ?? null,
    };
  });
}

let tableReady = false;

export async function ensureGateLogTable(): Promise<void> {
  if (tableReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS tf_gate_observations (
      date             TEXT    NOT NULL,
      bucketTs         INTEGER NOT NULL,
      scanMin          INTEGER NOT NULL,
      symbol           TEXT    NOT NULL,
      side             TEXT    NOT NULL,
      rank             INTEGER NOT NULL,
      tfR              REAL    NOT NULL,
      deltaR           REAL,
      pctChange        REAL,
      orb              INTEGER,
      beacon           INTEGER,
      pool             INTEGER,
      inNseList        INTEGER,
      climbing         INTEGER,
      moving           INTEGER,
      notExtended      INTEGER,
      notChasing       INTEGER,
      fresh            INTEGER,
      poolCr           REAL,
      sinceEntryPct    REAL,
      dayMovePct       REAL,
      firstCandleAdr   REAL,
      fromPrevCloseAdr REAL,
      ltp              REAL,
      picked           INTEGER NOT NULL,
      door2Eligible    INTEGER NOT NULL,
      boardAgeMin      REAL,
      deltaRSpanMin    REAL,
      door             TEXT,
      entryKind        TEXT,
      recordedAt       TEXT    NOT NULL,
      PRIMARY KEY (date, bucketTs, symbol)
    )
  `);
  // Idempotent column adds for tables created before enrichment.
  for (const col of ['boardAgeMin REAL', 'deltaRSpanMin REAL', 'door TEXT', 'entryKind TEXT']) {
    try { await prisma.$executeRawUnsafe(`ALTER TABLE tf_gate_observations ADD COLUMN ${col}`); } catch { /* exists */ }
  }
  tableReady = true;
}

/** Fire-and-forget safe: never throws, so the scan that called it is never affected. Returns rows written. */
export async function recordGateObservations(rows: readonly GateLogRow[], nowMs: number = Date.now()): Promise<number> {
  if (rows.length === 0) return 0;
  try {
    await ensureGateLogTable();
    const at = new Date(nowMs).toISOString();
    for (const r of rows) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO tf_gate_observations
           (date, bucketTs, scanMin, symbol, side, rank, tfR, deltaR, pctChange,
            orb, beacon, pool, inNseList, climbing, moving, notExtended, notChasing, fresh,
            poolCr, sinceEntryPct, dayMovePct, firstCandleAdr, fromPrevCloseAdr, ltp, picked, door2Eligible, boardAgeMin, deltaRSpanMin, door, entryKind, recordedAt)
         VALUES (?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(date, bucketTs, symbol) DO UPDATE SET
           scanMin=excluded.scanMin, side=excluded.side, rank=excluded.rank, tfR=excluded.tfR, deltaR=excluded.deltaR,
           pctChange=excluded.pctChange, orb=excluded.orb, beacon=excluded.beacon, pool=excluded.pool,
           inNseList=excluded.inNseList, climbing=excluded.climbing, moving=excluded.moving,
           notExtended=excluded.notExtended, notChasing=excluded.notChasing, fresh=excluded.fresh,
           poolCr=excluded.poolCr, sinceEntryPct=excluded.sinceEntryPct, dayMovePct=excluded.dayMovePct,
           firstCandleAdr=excluded.firstCandleAdr, fromPrevCloseAdr=excluded.fromPrevCloseAdr, ltp=excluded.ltp,
           picked=excluded.picked, door2Eligible=excluded.door2Eligible, boardAgeMin=excluded.boardAgeMin, deltaRSpanMin=excluded.deltaRSpanMin, door=excluded.door, entryKind=excluded.entryKind, recordedAt=excluded.recordedAt`,
        r.date, r.bucketTs, r.scanMin, r.symbol, r.side, r.rank, r.tfR, r.deltaR, r.pctChange,
        r.gates.orb, r.gates.beacon, r.gates.pool, r.gates.inNseList, r.gates.climbing, r.gates.moving,
        r.gates.notExtended, r.gates.notChasing, r.gates.fresh,
        r.poolCr, r.sinceEntryPct, r.dayMovePct, r.firstCandleAdr, r.fromPrevCloseAdr, r.ltp,
        r.picked, r.door2Eligible, r.boardAgeMin, r.deltaRSpanMin, r.door, r.entryKind, at
      );
    }
    return rows.length;
  } catch (err) {
    console.warn(`${TAG} not recorded (scan unaffected): ${(err as Error).message}`);
    return 0;
  }
}
