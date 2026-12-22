/**
 * Batched price snapshots for F&O names OUTSIDE the priority set (Fyers
 * Standard plan, 2026-11-17): one quotes call per 50 symbols per cycle instead
 * of 3 calls per symbol. Kept in their OWN table — a snapshot is a point
 * reading (day open/high/low so far + last price), never a 5-min candle, so it
 * is never written into fyers_candles.
 */
import { prisma } from '@/lib/db';
import { FYERS_CANDLE_RETENTION_SESSIONS } from './candle-store';

export interface QuoteSnapshot {
  symbol: string;
  tsMs: number;
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  volume: number | null;
  /** Best bid / best ask PRICES from the same quotes call (null = not sent).
   *  DISPLAY ONLY (/live spread for names outside the priority set): the
   *  scanner never reads them — it makes its own fresh depth call. */
  bid: number | null;
  ask: number | null;
}

let ready = false;

async function ensureTable(): Promise<void> {
  if (ready) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS fyers_quote_snapshots (
      symbol    TEXT    NOT NULL,
      date      TEXT    NOT NULL,
      tsMs      INTEGER NOT NULL,
      ltp       REAL    NOT NULL,
      open      REAL,
      high      REAL,
      low       REAL,
      prevClose REAL,
      volume    REAL,
      bid       REAL,
      ask       REAL,
      PRIMARY KEY (symbol, date, tsMs)
    )`);
  // Tables created before bid/ask (2026-12-22) gain the columns once. ADD
  // COLUMN is a metadata-only change in SQLite — no table rewrite.
  const cols = await prisma.$queryRawUnsafe<{ name: string }[]>(`PRAGMA table_info(fyers_quote_snapshots)`);
  const have = new Set(cols.map((c) => c.name));
  for (const col of ['bid', 'ask']) {
    if (!have.has(col)) await prisma.$executeRawUnsafe(`ALTER TABLE fyers_quote_snapshots ADD COLUMN ${col} REAL`);
  }
  ready = true;
}

export async function recordQuoteSnapshots(date: string, rows: QuoteSnapshot[]): Promise<number> {
  if (rows.length === 0) return 0;
  await ensureTable();
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    await prisma.$executeRawUnsafe(
      `INSERT OR REPLACE INTO fyers_quote_snapshots (symbol, date, tsMs, ltp, open, high, low, prevClose, volume, bid, ask)
       VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
      ...chunk.flatMap((r) => [r.symbol, date, r.tsMs, r.ltp, r.open, r.high, r.low, r.prevClose, r.volume, r.bid, r.ask])
    );
  }
  return rows.length;
}

export async function getLatestQuoteSnapshots(symbols: string[], date: string): Promise<Map<string, QuoteSnapshot>> {
  const out = new Map<string, QuoteSnapshot>();
  if (symbols.length === 0) return out;
  await ensureTable();
  const placeholders = symbols.map(() => '?').join(',');
  const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    `SELECT s.* FROM fyers_quote_snapshots s
       JOIN (SELECT symbol, MAX(tsMs) AS tsMs FROM fyers_quote_snapshots
              WHERE date = ? AND symbol IN (${placeholders}) GROUP BY symbol) latest
         ON latest.symbol = s.symbol AND latest.tsMs = s.tsMs
      WHERE s.date = ?`,
    date,
    ...symbols,
    date
  );
  const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  for (const r of rows) {
    out.set(String(r.symbol), {
      symbol: String(r.symbol),
      tsMs: Number(r.tsMs),
      ltp: Number(r.ltp),
      open: num(r.open),
      high: num(r.high),
      low: num(r.low),
      prevClose: num(r.prevClose),
      volume: num(r.volume),
      bid: num(r.bid),
      ask: num(r.ask),
    });
  }
  return out;
}

export async function pruneQuoteSnapshotHistory(): Promise<number> {
  await ensureTable();
  return prisma.$executeRawUnsafe(
    `DELETE FROM fyers_quote_snapshots WHERE date NOT IN (
       SELECT DISTINCT date FROM fyers_quote_snapshots ORDER BY date DESC LIMIT ${FYERS_CANDLE_RETENTION_SESSIONS}
     )`
  );
}

/**
 * The equity price /api/live/quote serves as a row's `ltp` (and so the price the scanner decides on): the
 * symbol's latest recorded EQ candle, unless a batched quote snapshot is newer than that candle's 5-min
 * bucket. Names outside the Fyers priority set have no fresh candles (Standard-plan budget, 2026-11-17) —
 * only a snapshot each cycle. A snapshot's open/high/low are the DAY's so far, never a 5-min bar.
 */
export function freshestEqQuote<C extends { bucketTs: number; close: number | null; open: number | null; high: number | null; low: number | null }>(
  candle: C | undefined,
  snap: QuoteSnapshot | undefined
): { close: number | null; open: number | null; high: number | null; low: number | null } | undefined {
  return snap && (!candle || snap.tsMs > (candle.bucketTs + 300) * 1000)
    ? { close: snap.ltp, open: snap.open, high: snap.high, low: snap.low }
    : candle;
}

/**
 * DB-only: each symbol's `ltp` exactly as /api/live/quote derives it (freshestEqQuote over the latest EQ candle
 * and the latest snapshot for `date`), plus a stamp of the readings it came from. No broker call.
 */
export async function loadRecordedEqPrices(
  symbols: string[],
  date: string
): Promise<Map<string, { ltp: number | null; stamp: string }>> {
  const out = new Map<string, { ltp: number | null; stamp: string }>();
  if (symbols.length === 0) return out;
  const placeholders = symbols.map(() => '?').join(',');
  const candles = await prisma.$queryRawUnsafe<{ symbol: string; bucketTs: number; open: number; high: number; low: number; close: number }[]>(
    `SELECT c.symbol, c.bucketTs, c.open, c.high, c.low, c.close
       FROM fyers_candles c
       JOIN (SELECT symbol, MAX(bucketTs) AS bucketTs
               FROM fyers_candles WHERE date = ? AND instrument = 'EQ' AND symbol IN (${placeholders})
              GROUP BY symbol) latest
         ON latest.symbol = c.symbol AND latest.bucketTs = c.bucketTs
      WHERE c.date = ? AND c.instrument = 'EQ'`,
    date,
    ...symbols,
    date
  );
  const bySymbol = new Map(candles.map((c) => [c.symbol, { ...c, bucketTs: Number(c.bucketTs) }]));
  const snaps = await getLatestQuoteSnapshots(symbols, date).catch(() => new Map<string, QuoteSnapshot>());
  for (const symbol of symbols) {
    const candle = bySymbol.get(symbol);
    const snap = snaps.get(symbol);
    const q = freshestEqQuote(candle, snap);
    out.set(symbol, {
      ltp: q?.close ?? null,
      stamp: `${candle?.bucketTs ?? ''}:${candle?.close ?? ''}:${snap?.tsMs ?? ''}`,
    });
  }
  return out;
}
