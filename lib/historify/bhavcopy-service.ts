/**
 * Bhavcopy Service — ported from the parent project's
 * `lib/r-factor/bhavcopy-service.ts` (same NSE endpoints, parsers, and
 * aggregation; the local JSON-cache import step is dropped — this project has
 * no `lib/cache`).
 *
 * Downloads official NSE end-of-day data per trading date:
 *   - F&O bhavcopy  (per-contract → aggregated per symbol, nearest-expiry futures)
 *   - Equity bhavcopy (OHLC, volume, turnover, trades)
 *   - MTO delivery data (delivery qty / %)
 * and stores one row per (date, symbol) in `bhavcopy_days`.
 *
 * Sync is explicit (user-triggered), never automatic. nseindia.com is visited
 * first for a session cookie, but archive downloads try WITHOUT it first —
 * since 2026-11 NSE hangs archive requests that carry it (nseArchiveHeaders).
 */

import { inflateRawSync } from 'node:zlib';
import { prisma } from '@/lib/db';

const NSE_BASE = 'https://nsearchives.nseindia.com/content';
const NSE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Encoding': 'gzip, deflate, br',
  Referer: 'https://www.nseindia.com/',
};

export interface BhavcopyStatus {
  rows: number;
  symbols: number;
  dates: number;
  latestDate: string | null;
}

/** Current coverage of the bhavcopy_days table. */
export async function getBhavcopyStatus(): Promise<BhavcopyStatus> {
  const [rows, dates, latest] = await Promise.all([
    prisma.bhavcopyDay.count(),
    prisma.bhavcopyDay.findMany({ select: { date: true }, distinct: ['date'] }),
    prisma.bhavcopyDay.findFirst({ select: { date: true }, orderBy: { date: 'desc' } }),
  ]);
  const symbols = await prisma.bhavcopyDay.findMany({ select: { symbol: true }, distinct: ['symbol'] });
  return { rows, symbols: symbols.length, dates: dates.length, latestDate: latest?.date ?? null };
}

/**
 * Per-(symbol, expiry) option OI table — the contract-month breakdown that the
 * summed `optOi` in bhavcopy_days throws away. Created on demand via raw SQL
 * (same pattern as the backtest tables), so no Prisma migration is needed.
 */
export async function ensureOptionExpiryTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS bhavcopy_option_expiry (
      date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      expiry TEXT NOT NULL,
      optOi REAL NOT NULL DEFAULT 0,
      optVolume REAL NOT NULL DEFAULT 0,
      lotSize REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (symbol, date, expiry)
    )
  `);
  await addColumnIfMissing('bhavcopy_option_expiry', 'lotSize');
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_optexp_symbol_expiry_date ON bhavcopy_option_expiry (symbol, expiry, date)`,
  );
}

/**
 * Add a `REAL NOT NULL DEFAULT 0` column to a per-expiry table if it isn't there
 * yet — lets the `lotSize` addition land on databases created before it existed,
 * without a Prisma migration (these tables are raw-SQL managed).
 */
async function addColumnIfMissing(table: string, column: string): Promise<void> {
  const cols = await prisma.$queryRawUnsafe<{ name: string }[]>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await prisma.$executeRawUnsafe(`ALTER TABLE ${table} ADD COLUMN ${column} REAL NOT NULL DEFAULT 0`);
  }
}

/**
 * Per-(symbol, expiry) FUTURES OI table — the futures-side counterpart to
 * bhavcopy_option_expiry. The summed `futOi` in bhavcopy_days is in shares and
 * throws away the contract-month split; that split is required to count OI in
 * *contracts* across a lot-size revision (different expiries carry different lot
 * sizes during the roll). Created on demand via raw SQL, same as the options one.
 */
export async function ensureFutExpiryTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS bhavcopy_fut_expiry (
      date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      expiry TEXT NOT NULL,
      futOi REAL NOT NULL DEFAULT 0,
      futVolume REAL NOT NULL DEFAULT 0,
      lotSize REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (symbol, date, expiry)
    )
  `);
  await addColumnIfMissing('bhavcopy_fut_expiry', 'lotSize');
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_futexp_symbol_expiry_date ON bhavcopy_fut_expiry (symbol, expiry, date)`,
  );
}

/**
 * Per-(symbol, expiry, type, strike) OPTION close/OI table — the single traded
 * strike's daily premium and OI, straight from the bhavcopy file. This is what the
 * data-downloader's "option flow" read needs (premium + OI day-over-day), letting
 * it work WITHOUT the per-trade Dhan download. Scoped at capture time to the strikes
 * that actually appear in TF trades (~hundreds of keys), so the table stays small.
 */
export async function ensureOptionStrikeTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS bhavcopy_option_strike (
      date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      expiry TEXT NOT NULL,
      optionType TEXT NOT NULL,
      strike REAL NOT NULL,
      close REAL NOT NULL DEFAULT 0,
      oi REAL NOT NULL DEFAULT 0,
      volume REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (symbol, date, expiry, optionType, strike)
    )
  `);
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS idx_optstrike_lookup ON bhavcopy_option_strike (symbol, optionType, strike, expiry, date)`,
  );
}

/**
 * Daily close + OI for ONE option contract (symbol + expiry + type + strike),
 * newest first — the bhavcopy-sourced premium/OI series the data-downloader's
 * option-flow read consumes (replacing the Dhan single-strike candles).
 */
export async function getStrikeDailySeries(
  symbol: string,
  optionType: string,
  strike: number,
  expiry: string,
  onOrBefore: string,
  limit: number,
): Promise<{ date: string; close: number; oi: number }[]> {
  await ensureOptionStrikeTable();
  const rows = await prisma.$queryRawUnsafe<{ date: string; close: number; oi: number }[]>(
    `SELECT date, close, oi FROM bhavcopy_option_strike
     WHERE symbol = ? AND optionType = ? AND strike = ? AND expiry = ? AND date <= ?
     ORDER BY date DESC LIMIT ?`,
    symbol,
    optionType,
    strike,
    expiry,
    onOrBefore,
    limit,
  );
  return rows.map((r) => ({ date: r.date, close: Number(r.close), oi: Number(r.oi) }));
}

/**
 * `${symbol}|${optionType}|${strike}` → set of dates we have a bhavcopy strike row
 * for. Used by the data-downloader status check so a trade's option leg counts as
 * present when bhavcopy covers the traded strike (no Dhan download required).
 */
export async function getStrikeDateMap(): Promise<Map<string, Set<string>>> {
  await ensureOptionStrikeTable();
  const rows = await prisma.$queryRawUnsafe<{ symbol: string; optionType: string; strike: number; date: string }[]>(
    `SELECT DISTINCT symbol, optionType, strike, date FROM bhavcopy_option_strike`,
  );
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    const k = `${r.symbol}|${r.optionType}|${r.strike}`;
    let s = map.get(k);
    if (!s) {
      s = new Set();
      map.set(k, s);
    }
    s.add(r.date);
  }
  return map;
}

/**
 * Daily option OI/volume for ONE contract (symbol + expiry month), newest first.
 * This is a single contract's life — it builds steadily and only resets on its
 * OWN expiry, so a level-vs-average over it never mixes contract cycles.
 */
export async function getOptionExpiryOISeries(
  symbol: string,
  expiry: string,
  onOrBefore: string,
  limit: number,
): Promise<{ date: string; optOi: number; optVolume: number }[]> {
  await ensureOptionExpiryTable();
  const rows = await prisma.$queryRawUnsafe<{ date: string; optOi: number; optVolume: number }[]>(
    `SELECT date, optOi, optVolume FROM bhavcopy_option_expiry
     WHERE symbol = ? AND expiry = ? AND date <= ?
     ORDER BY date DESC LIMIT ?`,
    symbol,
    expiry,
    onOrBefore,
    limit,
  );
  return rows.map((r) => ({ date: r.date, optOi: Number(r.optOi), optVolume: Number(r.optVolume) }));
}

/**
 * Sync bhavcopy data from NSE for the last N trading days (missing dates only).
 */
export async function syncBhavcopy(
  days = 25,
  opts: { wantedStrikes?: Set<string> } = {},
): Promise<{ dates: number; rows: number; skipped: string[]; elapsed: string }> {
  const startMs = Date.now();
  // Capture single-strike option close/OI ONLY for these strikes (the data-downloader
  // passes its TF-traded strikes). Undefined for generic syncs → no per-strike work,
  // so other callers (e.g. backtest download) are unaffected.
  const wantedStrikes = opts.wantedStrikes && opts.wantedStrikes.size > 0 ? opts.wantedStrikes : undefined;

  await ensureOptionExpiryTable();
  await ensureFutExpiryTable();
  await addColumnIfMissing('bhavcopy_days', 'eqLastPrice');
  if (wantedStrikes) await ensureOptionStrikeTable();
  const candidateDates = getWeekdayDates(days + 10);
  const existingDays = new Set(
    (await prisma.bhavcopyDay.findMany({ select: { date: true }, distinct: ['date'] })).map((r) => r.date),
  );
  // Dates whose equity rows already carry the last-traded price (eqLastPrice>0).
  // Rows imported before that column existed report 0, so they get an equity
  // re-fetch + UPDATE — the movers UI shows last price (LastPric) to match the
  // live/Google numbers, not the official VWAP close (eqClose).
  const existingLastPrice = new Set(
    (
      await prisma.$queryRawUnsafe<{ date: string }[]>(
        `SELECT DISTINCT date FROM bhavcopy_days WHERE eqLastPrice > 0`,
      )
    ).map((r) => r.date),
  );
  // Dates that already have per-strike option rows (only relevant when capturing).
  const existingStrike = wantedStrikes
    ? new Set(
        (await prisma.$queryRawUnsafe<{ date: string }[]>(`SELECT DISTINCT date FROM bhavcopy_option_strike`)).map(
          (r) => r.date,
        ),
      )
    : new Set<string>();
  // A date "has" per-expiry data only once its lot column is populated (lotSize>0).
  // Rows imported before lotSize existed report 0 here, so they get re-fetched and
  // upserted with the real board lot — the contracts math needs the per-expiry lot.
  const existingExpiry = new Set(
    (
      await prisma.$queryRawUnsafe<{ date: string }[]>(
        `SELECT DISTINCT date FROM bhavcopy_option_expiry WHERE lotSize > 0`,
      )
    ).map((r) => r.date),
  );
  const existingFutExpiry = new Set(
    (
      await prisma.$queryRawUnsafe<{ date: string }[]>(
        `SELECT DISTINCT date FROM bhavcopy_fut_expiry WHERE lotSize > 0`,
      )
    ).map((r) => r.date),
  );
  // A date needs work if ANY table is missing it. This makes the per-expiry
  // tables backfill on the next sync for dates already in bhavcopy_days (we only
  // re-download F&O for those — equity/MTO are skipped since they're present).
  const needDates = candidateDates.filter((d) => {
    const k = formatDate(d);
    return (
      !existingDays.has(k) ||
      !existingExpiry.has(k) ||
      !existingFutExpiry.has(k) ||
      !existingLastPrice.has(k) ||
      (wantedStrikes !== undefined && !existingStrike.has(k))
    );
  });

  let totalRows = 0;
  let datesAdded = 0;
  const skipped: string[] = [];

  if (needDates.length === 0) {
    return { dates: 0, rows: 0, skipped, elapsed: `${((Date.now() - startMs) / 1000).toFixed(1)}s` };
  }

  console.log(
    `[Bhavcopy] ${existingDays.size} day-dates / ${existingExpiry.size} expiry-dates in DB, ${needDates.length} to fetch`,
  );
  const nseCookie = await getNSECookie();

  for (const date of needDates) {
    const dateKey = formatDate(date);
    const needDays = !existingDays.has(dateKey);
    const needExpiry = !existingExpiry.has(dateKey);
    const needFutExpiry = !existingFutExpiry.has(dateKey);
    // Existing row missing only the last-traded price → equity re-fetch + UPDATE.
    const needLastPrice = !needDays && !existingLastPrice.has(dateKey);
    console.log(
      `[Bhavcopy] ${dateKey} (days=${needDays}, optExpiry=${needExpiry}, futExpiry=${needFutExpiry}, lastPx=${needLastPrice})...`,
    );

    const needStrike = wantedStrikes !== undefined && !existingStrike.has(dateKey);
    const [fno, eqData, mtoData] = await Promise.all([
      fetchFnOBhavcopy(date, nseCookie, needStrike ? wantedStrikes : undefined),
      needDays || needLastPrice ? fetchEquityBhavcopy(date, nseCookie) : Promise.resolve(new Map<string, EqData>()),
      needDays ? fetchMTODeliveryData(date, nseCookie) : Promise.resolve(new Map<string, MTOData>()),
    ]);
    const fnoData = fno.bySymbol;

    if (fnoData.size === 0 && fno.byExpiry.size === 0 && fno.byExpiryFut.size === 0) {
      if (needDays && eqData.size === 0) {
        // Holiday, not-yet-published, or blocked — recorded, never fabricated.
        skipped.push(dateKey);
        console.log(`[Bhavcopy] ${dateKey} — no data (holiday/unpublished/blocked)`);
      } else {
        // Known trading day but F&O didn't come back this attempt — leave for next sync.
        console.log(`[Bhavcopy] ${dateKey} — F&O unavailable on retry; left for next sync`);
      }
      continue;
    }

    let touched = false;

    // bhavcopy_days (one row per symbol) — only when this date is new there.
    if (needDays && fnoData.size > 0 && eqData.size === 0) {
      // Audit 2026-12-22: equity file missing while F&O arrived would write
      // zero eq_close/OHLC rows that then look like real data forever
      // (INSERT OR IGNORE). Skip the day; next sync retries whole.
      console.log(`[Bhavcopy] ${dateKey} — equity bhavcopy empty, F&O present; skipping to avoid zero-poisoned rows`);
      skipped.push(dateKey);
      continue;
    }
    if (needDays && fnoData.size > 0) {
      const rows: string[] = [];
      for (const [symbol, fno2] of fnoData) {
        const eq = eqData.get(symbol);
        const mto = mtoData.get(symbol);
        rows.push(
          `(NULL, '${dateKey}', '${esc(symbol)}', ${eq?.eq_volume ?? 0}, ${eq?.eq_turnover ?? 0}, ${eq?.eq_open ?? 0}, ${eq?.eq_high ?? 0}, ${eq?.eq_low ?? 0}, ${eq?.eq_close ?? 0}, ${eq?.eq_last_price ?? 0}, ${eq?.eq_trades ?? 0}, ${mto?.eq_delivery_qty ?? 0}, ${mto?.eq_delivery_pct ?? 0}, ${fno2.fut_volume}, ${fno2.fut_oi}, ${fno2.fut_oi_change}, ${fno2.fut_turnover}, ${fno2.fut_trades}, ${fno2.opt_volume}, ${fno2.opt_oi}, ${fno2.opt_turnover}, ${fno2.opt_trades}, ${fno2.ce_volume}, ${fno2.pe_volume}, ${fno2.ce_trades}, ${fno2.pe_trades})`,
        );
      }
      const CHUNK = 200;
      for (let i = 0; i < rows.length; i += CHUNK) {
        await prisma.$executeRawUnsafe(
          `INSERT OR IGNORE INTO bhavcopy_days (id, date, symbol, eqVolume, eqTurnover, eqOpen, eqHigh, eqLow, eqClose, eqLastPrice, eqTrades, eqDeliveryQty, eqDeliveryPct, futVolume, futOi, futOiChange, futTurnover, futTrades, optVolume, optOi, optTurnover, optTrades, ceVolume, peVolume, ceTrades, peTrades) VALUES ${rows.slice(i, i + CHUNK).join(',')}`,
        );
      }
      totalRows += rows.length;
      touched = true;
      console.log(`[Bhavcopy] ${dateKey} — ${rows.length} stocks (bhavcopy_days)`);
    }

    // Backfill last-traded price onto rows that predate the eqLastPrice column
    // (one UPDATE for the date via a CASE map — no full re-insert / MTO re-fetch).
    if (needLastPrice && eqData.size > 0) {
      const present = [...eqData.entries()].filter(([, d]) => d.eq_last_price > 0);
      if (present.length > 0) {
        const cases = present.map(([sym, d]) => `WHEN '${esc(sym)}' THEN ${d.eq_last_price}`).join(' ');
        const syms = present.map(([sym]) => `'${esc(sym)}'`).join(',');
        await prisma.$executeRawUnsafe(
          `UPDATE bhavcopy_days SET eqLastPrice = CASE symbol ${cases} ELSE eqLastPrice END
           WHERE date = '${dateKey}' AND symbol IN (${syms})`,
        );
        touched = true;
        console.log(`[Bhavcopy] ${dateKey} — last price backfilled (${present.length} symbols)`);
      }
    }

    // bhavcopy_option_expiry (one row per symbol per contract-month).
    if (needExpiry && fno.byExpiry.size > 0) {
      const exRows = [...fno.byExpiry.values()].map(
        (e) => `('${dateKey}', '${esc(e.symbol)}', '${esc(e.expiry)}', ${e.opt_oi}, ${e.opt_volume}, ${e.lot})`,
      );
      const CHUNK = 200;
      for (let i = 0; i < exRows.length; i += CHUNK) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO bhavcopy_option_expiry (date, symbol, expiry, optOi, optVolume, lotSize) VALUES ${exRows.slice(i, i + CHUNK).join(',')}
           ON CONFLICT(symbol, date, expiry) DO UPDATE SET optOi=excluded.optOi, optVolume=excluded.optVolume, lotSize=excluded.lotSize`,
        );
      }
      touched = true;
      console.log(`[Bhavcopy] ${dateKey} — ${exRows.length} contract-months (option_expiry)`);
    }

    // bhavcopy_fut_expiry (one row per symbol per futures contract-month).
    if (needFutExpiry && fno.byExpiryFut.size > 0) {
      const futRows = [...fno.byExpiryFut.values()].map(
        (e) => `('${dateKey}', '${esc(e.symbol)}', '${esc(e.expiry)}', ${e.fut_oi}, ${e.fut_volume}, ${e.lot})`,
      );
      const CHUNK = 200;
      for (let i = 0; i < futRows.length; i += CHUNK) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO bhavcopy_fut_expiry (date, symbol, expiry, futOi, futVolume, lotSize) VALUES ${futRows.slice(i, i + CHUNK).join(',')}
           ON CONFLICT(symbol, date, expiry) DO UPDATE SET futOi=excluded.futOi, futVolume=excluded.futVolume, lotSize=excluded.lotSize`,
        );
      }
      touched = true;
      console.log(`[Bhavcopy] ${dateKey} — ${futRows.length} futures contract-months (fut_expiry)`);
    }

    // bhavcopy_option_strike — single-strike close/OI for the TF-traded strikes only.
    if (needStrike && fno.byStrike.size > 0) {
      const stRows = [...fno.byStrike.values()].map(
        (s) =>
          `('${dateKey}', '${esc(s.symbol)}', '${esc(s.expiry)}', '${esc(s.optionType)}', ${s.strike}, ${s.close}, ${s.oi}, ${s.volume})`,
      );
      const CHUNK = 200;
      for (let i = 0; i < stRows.length; i += CHUNK) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO bhavcopy_option_strike (date, symbol, expiry, optionType, strike, close, oi, volume) VALUES ${stRows.slice(i, i + CHUNK).join(',')}
           ON CONFLICT(symbol, date, expiry, optionType, strike) DO UPDATE SET close=excluded.close, oi=excluded.oi, volume=excluded.volume`,
        );
      }
      touched = true;
      console.log(`[Bhavcopy] ${dateKey} — ${stRows.length} traded-strike option rows (option_strike)`);
    }

    if (touched) datesAdded++;
  }

  const elapsed = `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
  console.log(`[Bhavcopy] Sync done: ${datesAdded} dates, ${totalRows} rows in ${elapsed}`);
  return { dates: datesAdded, rows: totalRows, skipped, elapsed };
}

/** Get NSE session cookie by visiting nseindia.com first. Only a FALLBACK for archive downloads (see nseArchiveHeaders). */
async function getNSECookie(): Promise<string> {
  try {
    const res = await fetch('https://www.nseindia.com/', {
      headers: {
        'User-Agent': NSE_HEADERS['User-Agent'],
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
    });
    const cookies = res.headers.getSetCookie?.() || [];
    const cookieStr = cookies.map((c) => c.split(';')[0]).join('; ');
    console.log(`[Bhavcopy] Got ${cookies.length} NSE session cookies`);
    return cookieStr;
  } catch (e) {
    console.error('[Bhavcopy] Failed to get NSE cookie:', e);
    return '';
  }
}

// ─── Internal helpers (verbatim from the parent implementation) ──────────────

function esc(s: string): string {
  return s.replace(/'/g, "''");
}

function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateForUrl(date: Date): string {
  return formatDate(date).replace(/-/g, '');
}

function getWeekdayDates(count: number): Date[] {
  const dates: Date[] = [];
  const current = new Date();
  // Start from TODAY (not yesterday) so a post-publish evening sync picks up the
  // current session. Before NSE publishes, today's fetch just no-ops (skipped)
  // and is retried on the next sync — needDates only requests dates not already
  // stored, so an unavailable today is cheap and self-heals.
  while (dates.length < count) {
    const day = current.getDay();
    if (day !== 0 && day !== 6) {
      dates.push(new Date(current));
    }
    current.setDate(current.getDate() - 1);
  }
  return dates.reverse(); // oldest first
}

function parseCSV(csv: string): Record<string, string>[] {
  const lines = csv.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.trim());
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].split(',').map((v) => v.trim().replace(/^"|"$/g, ''));
    if (values.length !== headers.length) continue;
    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = values[j];
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Minimal ZIP extractor using only Node's built-in zlib — deliberately NO
 * third-party unzip dependency. Walks the End-of-Central-Directory record to
 * find the first .csv entry (NSE bhavcopy zips contain exactly one CSV) and
 * inflates it. Handles methods 0 (stored) and 8 (deflate); NSE files are far
 * below zip64 thresholds.
 */
function extractCsvFromZip(buffer: Buffer): string | null {
  // Locate EOCD (signature 0x06054b50) scanning back over a possible comment.
  const minEocd = 22;
  if (buffer.length < minEocd) return null;
  let eocd = -1;
  const scanStart = Math.max(0, buffer.length - minEocd - 65536);
  for (let i = buffer.length - minEocd; i >= scanStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16); // central directory start

  for (let n = 0; n < entryCount; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);

    if (name.toLowerCase().endsWith('.csv')) {
      // Local header: 30 fixed bytes + name + extra (lengths re-read locally —
      // they can differ from the central directory copy).
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const localNameLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const data = buffer.subarray(dataStart, dataStart + compSize);
      if (method === 0) return data.toString('utf8');
      if (method === 8) return inflateRawSync(data).toString('utf8');
      return null; // unsupported compression method
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Download + extract an NSE bhavcopy zip, with retry/backoff.
 *
 * NSE throttles (403/429/5xx/timeout) during long sequential syncs. Without
 * retries, a throttled request looked identical to "no file" and the trading day
 * was silently dropped — mislabeled as a holiday. Now transient failures are
 * retried with backoff; only a genuine 404 (file doesn't exist — real holiday or
 * not-yet-published) returns immediately. Returns null only after exhausting
 * retries or on a true 404.
 */
/**
 * Headers for an nsearchives request. Odd attempts go WITHOUT the homepage
 * cookie, even attempts WITH it. Why: from ~2026-11-13 NSE's Akamai edge HANGS
 * (no response, 20s timeout) any nsearchives request carrying the nseindia.com
 * homepage cookies (AKA_A2/ak_bmsc/bm_mi), while the same request with no
 * cookie returns the file in ~80ms — reproduced inside the prod container
 * 2026-11-17. Every sync since returned "no data" for real sessions. The
 * cookie stays as the fallback in case NSE flips the rule back.
 */
function nseArchiveHeaders(cookie: string, attempt: number): Record<string, string> {
  const hdrs: Record<string, string> = { ...NSE_HEADERS };
  if (cookie && attempt % 2 === 0) hdrs.Cookie = cookie;
  return hdrs;
}

async function downloadAndExtractZip(url: string, cookie = '', attempts = 4): Promise<string | null> {
  let lastFailure = 'unknown';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    let res: Response | null = null;
    try {
      res = await fetch(url, { headers: nseArchiveHeaders(cookie, attempt), signal: controller.signal });
    } catch (err) {
      // network error / timeout — transient, fall through to retry
      lastFailure = (err as Error).name === 'AbortError' ? 'timeout' : (err as Error).message;
    } finally {
      clearTimeout(timeout);
    }
    if (res) {
      if (res.status === 404) return null; // genuine: no file for this date (holiday/unpublished)
      if (res.ok) {
        const buffer = Buffer.from(await res.arrayBuffer());
        try {
          const csv = extractCsvFromZip(buffer);
          if (csv) return csv;
          lastFailure = 'empty zip';
        } catch {
          // corrupt/partial download — retry
          lastFailure = 'corrupt zip';
        }
      } else {
        // 403/429/5xx → throttled, retry
        lastFailure = `HTTP ${res.status}`;
      }
    }
    if (attempt < attempts) await sleep(500 * 2 ** (attempt - 1)); // 0.5s → 1s → 2s
  }
  // Not a 404 — the file may well exist. Say so, or a block reads as a holiday.
  console.warn(`[Bhavcopy] download failed after ${attempts} attempts (${lastFailure}): ${url}`);
  return null;
}

interface FnOData {
  fut_oi: number;
  fut_oi_change: number;
  fut_volume: number;
  fut_turnover: number;
  fut_trades: number;
  opt_oi: number;
  opt_volume: number;
  opt_turnover: number;
  opt_trades: number;
  ce_volume: number;
  pe_volume: number;
  ce_trades: number;
  pe_trades: number;
}

interface EqData {
  eq_volume: number;
  eq_turnover: number;
  eq_open: number;
  eq_high: number;
  eq_low: number;
  eq_close: number; // NSE official VWAP close (ClsPric)
  eq_last_price: number; // final traded price (LastPric) — what live/Google show
  eq_trades: number;
}

interface MTOData {
  eq_delivery_qty: number;
  eq_delivery_pct: number;
}

/** Per-(symbol, expiry) option OI/volume — keeps the contract-month breakdown that
 *  the summed `opt_oi` discards, so a trade's own contract can be tracked across
 *  monthly expiries (the summed total steps down when a month's strikes roll off). */
interface OptionExpiryAgg {
  symbol: string;
  expiry: string; // ISO YYYY-MM-DD, exactly as the exchange file reports XpryDt
  opt_oi: number;
  opt_volume: number;
  lot: number; // NewBrdLotQty — that contract's board lot, straight from the file
}

/** Per-(symbol, expiry) FUTURES OI/volume — the futures counterpart to
 *  OptionExpiryAgg, kept so OI can be counted in contracts (÷ that expiry's lot)
 *  across a lot-size revision, when the summed shares total is misleading. */
interface FutExpiryAgg {
  symbol: string;
  expiry: string; // ISO YYYY-MM-DD, exactly as the exchange file reports XpryDt
  fut_oi: number;
  fut_volume: number;
  lot: number; // NewBrdLotQty — that contract's board lot, straight from the file
}

/** Single option contract's close/OI — captured ONLY for strikes the caller asks
 *  for (wantedStrikes), so the data-downloader's option-flow read has the traded
 *  strike's premium + OI without a Dhan download. */
interface OptionStrikeAgg {
  symbol: string;
  expiry: string;
  optionType: string;
  strike: number;
  close: number;
  oi: number;
  volume: number;
}

async function fetchFnOBhavcopy(
  date: Date,
  cookie = '',
  wantedStrikes?: Set<string>,
): Promise<{
  bySymbol: Map<string, FnOData>;
  byExpiry: Map<string, OptionExpiryAgg>;
  byExpiryFut: Map<string, FutExpiryAgg>;
  byStrike: Map<string, OptionStrikeAgg>;
}> {
  const dateStr = formatDateForUrl(date);
  const url = `${NSE_BASE}/fo/BhavCopy_NSE_FO_0_0_0_${dateStr}_F_0000.csv.zip`;
  const csv = await downloadAndExtractZip(url, cookie);
  if (!csv) return { bySymbol: new Map(), byExpiry: new Map(), byExpiryFut: new Map(), byStrike: new Map() };

  const rows = parseCSV(csv);
  const result = new Map<string, FnOData>();
  const byExpiry = new Map<string, OptionExpiryAgg>();
  const byExpiryFut = new Map<string, FutExpiryAgg>();
  const byStrike = new Map<string, OptionStrikeAgg>();
  const futuresRows = new Map<string, { expiry: string; row: Record<string, string> }[]>();
  const optionsRows: Record<string, string>[] = [];

  for (const row of rows) {
    const type = row.FinInstrmTp;
    const symbol = row.TckrSymb;
    if (!symbol) continue;
    if (type === 'STF') {
      if (!futuresRows.has(symbol)) futuresRows.set(symbol, []);
      futuresRows.get(symbol)?.push({ expiry: row.XpryDt, row });
    } else if (type === 'STO') {
      optionsRows.push(row);
    }
  }

  for (const [symbol, entries] of futuresRows) {
    // TOTAL open interest / turnover summed across ALL futures contracts (every
    // expiry), not a single contract. This is the unambiguous "open interest in
    // this stock's futures" and is immune to all three single-contract artifacts:
    //   - maturation ramp (a far-month contract's OI growing as it nears expiry),
    //   - rollover dip (front-month handover splitting OI across two months),
    //   - near-expiry husk (the expiring contract lingering with near-zero OI).
    // Summing every series means none of those can distort the daily number.
    let fut_oi = 0;
    let fut_oi_change = 0;
    let fut_volume = 0;
    let fut_turnover = 0;
    let fut_trades = 0;
    for (const { expiry, row: r } of entries) {
      const oi = Number.parseFloat(r.OpnIntrst) || 0;
      const vol = Number.parseFloat(r.TtlTradgVol) || 0;
      const lot = Number.parseFloat(r.NewBrdLotQty) || 0;
      fut_oi += oi;
      fut_oi_change += Number.parseFloat(r.ChngInOpnIntrst) || 0;
      fut_volume += vol;
      fut_turnover += Number.parseFloat(r.TtlTrfVal) || 0;
      fut_trades += Number.parseInt(r.TtlNbOfTxsExctd, 10) || 0;

      // Per-contract-month futures breakdown (kept ALONGSIDE the summed total).
      if (expiry) {
        const k = `${symbol}|${expiry}`;
        const e = byExpiryFut.get(k);
        if (e) {
          e.fut_oi += oi;
          e.fut_volume += vol;
          if (lot > 0) e.lot = lot;
        } else {
          byExpiryFut.set(k, { symbol, expiry, fut_oi: oi, fut_volume: vol, lot });
        }
      }
    }
    result.set(symbol, {
      fut_oi,
      fut_oi_change,
      fut_volume,
      fut_turnover,
      fut_trades,
      opt_oi: 0,
      opt_volume: 0,
      opt_turnover: 0,
      opt_trades: 0,
      ce_volume: 0,
      pe_volume: 0,
      ce_trades: 0,
      pe_trades: 0,
    });
  }

  for (const row of optionsRows) {
    const symbol = row.TckrSymb;
    if (!symbol) continue;
    const vol = Number.parseFloat(row.TtlTradgVol) || 0;
    const optType = row.OptnTp;
    const txs = Number.parseInt(row.TtlNbOfTxsExctd, 10) || 0;
    const oi = Number.parseFloat(row.OpnIntrst) || 0;

    // Per-contract-month breakdown (kept ALONGSIDE the summed total below).
    const expiry = row.XpryDt;
    if (expiry) {
      const lot = Number.parseFloat(row.NewBrdLotQty) || 0;
      const k = `${symbol}|${expiry}`;
      const e = byExpiry.get(k);
      if (e) {
        e.opt_oi += oi;
        e.opt_volume += vol;
        if (lot > 0) e.lot = lot; // same lot across an expiry's strikes; keep a positive one
      } else {
        byExpiry.set(k, { symbol, expiry, opt_oi: oi, opt_volume: vol, lot });
      }

      // Single-strike close/OI — ONLY for strikes the caller asked for (TF-traded
      // strikes). One STO row = one strike+expiry+type, so capture directly.
      const strike = Number.parseFloat(row.StrkPric) || 0;
      if (wantedStrikes?.has(`${symbol}|${optType}|${strike}`)) {
        byStrike.set(`${symbol}|${expiry}|${optType}|${strike}`, {
          symbol,
          expiry,
          optionType: optType,
          strike,
          close: Number.parseFloat(row.ClsPric) || 0,
          oi,
          volume: vol,
        });
      }
    }

    const existing = result.get(symbol);
    if (existing) {
      existing.opt_oi += oi;
      existing.opt_volume += vol;
      existing.opt_turnover += Number.parseFloat(row.TtlTrfVal) || 0;
      existing.opt_trades += txs;
      if (optType === 'CE') {
        existing.ce_volume += vol;
        existing.ce_trades += txs;
      } else if (optType === 'PE') {
        existing.pe_volume += vol;
        existing.pe_trades += txs;
      }
    } else {
      result.set(symbol, {
        fut_oi: 0,
        fut_oi_change: 0,
        fut_volume: 0,
        fut_turnover: 0,
        fut_trades: 0,
        opt_oi: oi,
        opt_volume: vol,
        opt_turnover: Number.parseFloat(row.TtlTrfVal) || 0,
        opt_trades: txs,
        ce_volume: optType === 'CE' ? vol : 0,
        pe_volume: optType === 'PE' ? vol : 0,
        ce_trades: optType === 'CE' ? txs : 0,
        pe_trades: optType === 'PE' ? txs : 0,
      });
    }
  }

  return { bySymbol: result, byExpiry, byExpiryFut, byStrike };
}

async function fetchEquityBhavcopy(date: Date, cookie = ''): Promise<Map<string, EqData>> {
  const dateStr = formatDateForUrl(date);
  const url = `${NSE_BASE}/cm/BhavCopy_NSE_CM_0_0_0_${dateStr}_F_0000.csv.zip`;
  const csv = await downloadAndExtractZip(url, cookie);
  if (!csv) return new Map();

  const rows = parseCSV(csv);
  const result = new Map<string, EqData>();
  for (const row of rows) {
    const symbol = row.TckrSymb;
    if (!symbol || row.SctySrs !== 'EQ') continue;
    result.set(symbol, {
      eq_volume: Number.parseFloat(row.TtlTradgVol) || 0,
      eq_turnover: Number.parseFloat(row.TtlTrfVal) || 0,
      eq_open: Number.parseFloat(row.OpnPric) || 0,
      eq_high: Number.parseFloat(row.HghPric) || 0,
      eq_low: Number.parseFloat(row.LwPric) || 0,
      eq_close: Number.parseFloat(row.ClsPric) || 0,
      eq_last_price: Number.parseFloat(row.LastPric) || 0,
      eq_trades: Number.parseInt(row.TtlNbOfTxsExctd, 10) || 0,
    });
  }
  return result;
}

async function fetchMTODeliveryData(date: Date, cookie = ''): Promise<Map<string, MTOData>> {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  const url = `${NSE_BASE}/archives/equities/mto/MTO_${dd}${mm}${yyyy}.DAT`;

  // No cookie first, then with it — see nseArchiveHeaders().
  let res: Response | null = null;
  // A 404 is final (MTO is 404 for every date at this path) — retrying it WITH
  // the cookie only buys a 15s hang per date.
  for (let attempt = 1; attempt <= 2 && !res?.ok && res?.status !== 404; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      res = await fetch(url, { headers: nseArchiveHeaders(cookie, attempt), signal: controller.signal });
    } catch {
      res = null;
    } finally {
      clearTimeout(timeout);
    }
  }

  if (!res?.ok) return new Map();

  const text = await res.text();
  const result = new Map<string, MTOData>();

  const lines = text.split('\n');
  for (const line of lines) {
    if (line.startsWith('#') || !line.trim()) continue;
    // Format: Record Type(02/03), Sr No, Name of Security, Segment(EQ), Traded Qty, Deliverable Qty, Delivery %
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length >= 7 && parts[3] === 'EQ') {
      result.set(parts[2], {
        eq_delivery_qty: Number.parseFloat(parts[5]) || 0,
        eq_delivery_pct: Number.parseFloat(parts[6]) || 0,
      });
    }
  }

  return result;
}
