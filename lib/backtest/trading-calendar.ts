/**
 * Trading calendar — OFFICIAL NSE holiday list only. Nothing inferred.
 *
 * Holidays come exclusively from `HolidaycalenderData.csv` (the NSE
 * trading-holiday calendar, 2025–2026, with occasion names), imported into the
 * `market_holidays` table with source 'nse-official-csv'.
 *
 * Weekends (Sat/Sun) are non-trading by rule — EXCEPT special sessions where
 * candle data proves the market traded (e.g. Union Budget day: Sat 2025-02-01,
 * Sun 2026-02-01). Session-presence is always checked first, so Muhurat
 * trading (an official holiday with a short live session) follows whatever the
 * symbol's data actually shows.
 *
 * A weekday with no data that is NOT on the official list is reported
 * neutrally as a "no market data" day — never labeled a holiday.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { queryRows } from './backtest-store';

const OFFICIAL_CSV = path.join(process.cwd(), 'HolidaycalenderData.csv');

/** Tentative 2027 weekday holidays — NSE had NOT published its official 2027
 *  circular as of 2026-12-22 (checked that day; exchanges publish mid/late
 *  December). Dates below are the consensus expected list from government/
 *  Maharashtra calendars as reported 2026-12-20..22 (e.g. pocketful.in,
 *  pacllatestnews.com stock-market-holidays-2027; Holi listed 22 Mar by most,
 *  23 Mar by some — circular will fix it; lunar dates may shift). They exist
 *  ONLY so 2027 does not fail-closed to a full stop on 1 Jan (operator
 *  review 2026-12-22): stored with source 'tentative-2027-unconfirmed',
 *  replaced automatically when the official CSV gains 2027 rows (official
 *  rows win on the same date; delete this list once the circular lands). */
export const TENTATIVE_HOLIDAYS_2027: HolidayEntry[] = [
  { date: '2027-01-26', occasion: 'Republic Day (tentative 2027)' },
  { date: '2027-03-10', occasion: 'Id-Ul-Fitr (Ramzan Eid) (tentative 2027)' },
  { date: '2027-03-22', occasion: 'Holi (tentative 2027)' },
  { date: '2027-03-26', occasion: 'Good Friday (tentative 2027)' },
  { date: '2027-04-14', occasion: 'Dr. Baba Saheb Ambedkar Jayanti (tentative 2027)' },
  { date: '2027-04-15', occasion: 'Shri Ram Navami (tentative 2027)' },
  { date: '2027-04-19', occasion: 'Shri Mahavir Jayanti (tentative 2027)' },
  { date: '2027-05-17', occasion: 'Bakri Id (tentative 2027)' },
  { date: '2027-06-16', occasion: 'Muharram (tentative 2027)' },
  { date: '2027-10-29', occasion: 'Diwali Laxmi Pujan (tentative 2027)' },
];

/** Loud, deduped (once per day per key) calendar-coverage alert. A calendar
 *  cliff must never be a SILENT stop (operator review 2026-12-22). */
export function alertCalendarCoverage(key: string, message: string): void {
  const host = globalThis as unknown as { __calendarAlertDay?: Record<string, string> };
  host.__calendarAlertDay ??= {};
  const today = new Date().toISOString().slice(0, 10);
  if (host.__calendarAlertDay[key] === today) return;
  host.__calendarAlertDay[key] = today;
  console.error(`[TradingCalendar] ${message}`);
  void import('@/lib/auto-trade/alerts')
    .then((m) => m.sendCriticalAlert(`🚨 HOLIDAY CALENDAR: ${message}`))
    .catch(() => {});
}

export interface HolidayEntry {
  date: string;
  occasion: string | null;
}

export interface WindowCalendar {
  /** Trading sessions (dates with data for the symbol) in the window. */
  sessions: number;
  /** Calendar span of the window (first → last session date). */
  spanFrom: string;
  spanTo: string;
  /** Weekend days inside the span with no market activity (normal weekends). */
  weekendsSkipped: number;
  /** Official NSE holidays inside the span (from the CSV, with occasion names). */
  holidays: HolidayEntry[];
  /** Market traded but THIS symbol has no data — a real data gap. */
  symbolGaps: string[];
  /** Weekend dates the market actually traded (special sessions, included). */
  specialSessions: string[];
  /** Weekdays with no data anywhere and not on the official list — reported, not labeled. */
  noDataDays: string[];
}

/**
 * Fail-closed session verdict for MONEY-TOUCHING entry paths (AT-007): true
 * only when the holiday calendar POSITIVELY verifies the date is a trading
 * day. The weekday/time check stays with isMarketHours(); this closes the gap
 * where approval and manual passes trusted weekday+clock alone and could act
 * on stale quotes during a weekday NSE holiday.
 *
 * Verification chain (mirrors the poller's fail-closed holiday logic):
 *   date listed as holiday          → false
 *   date beyond calendar coverage   → false (audit 2026-12-22: a populated
 *     2025–2026 table used to "verify" every 2027 weekday, holidays included)
 *   table populated, date not listed → true (cached per date)
 *   table empty                      → seed from the official CSV, re-check
 *   still unverifiable / DB error    → FALSE — never cached, retried next call
 *
 * Exits are NEVER gated on this — they only reduce risk.
 */
/** Coverage end of the official calendar: 31 Dec of the latest year present.
 *  A date after that is UNVERIFIED — the calendar says nothing about it. */
export function calendarCoverageEnd(holidayDates: Iterable<string>): string | null {
  let maxYear = 0;
  for (const d of holidayDates) {
    const y = Number(d.slice(0, 4));
    if (Number.isFinite(y) && y > maxYear) maxYear = y;
  }
  return maxYear > 0 ? `${maxYear}-12-31` : null;
}

export function calendarCoversDate(holidayDates: Iterable<string>, date: string): boolean {
  const end = calendarCoverageEnd(holidayDates);
  return end != null && date <= end;
}

export async function isVerifiedTradingDay(date: string): Promise<boolean> {
  const host = globalThis as unknown as { __verifiedTradingDay?: { date: string; verdict: boolean } };
  if (host.__verifiedTradingDay?.date === date) return host.__verifiedTradingDay.verdict;
  try {
    let verdict: boolean | null = null;
    try {
      const hit = await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM market_holidays WHERE date = ? LIMIT 1`, date);
      if (hit.length > 0) {
        verdict = false;
      } else {
        const rows = await prisma.$queryRawUnsafe<{ date: string }[]>(`SELECT date FROM market_holidays`);
        // Populated table that doesn't list the date verifies it ONLY inside
        // the calendar's coverage years; beyond them we know nothing.
        if (rows.length > 0) {
          const dates = rows.map((r: { date: string }) => r.date);
          verdict = calendarCoversDate(dates, date);
          const end = calendarCoverageEnd(dates);
          if (!verdict) {
            alertCalendarCoverage('beyond', `calendar coverage ends ${end}; ${date} is UNVERIFIED — new entries fail closed until HolidaycalenderData.csv is updated with the official list. Recording continues.`);
          } else if (end && date > new Date(Date.parse(end) - 45 * 86_400_000).toISOString().slice(0, 10)) {
            alertCalendarCoverage('expiring', `calendar coverage ends ${end} (within 45 days) — update HolidaycalenderData.csv with the official next-year list before then.`);
          }
          // The tentative 2027 rows extend coverage, which silences both alerts
          // above — so while any are in use, say so daily until the official
          // circular replaces them (they are unverified, not NSE's list).
          if (verdict) {
            const tentative = await prisma.$queryRawUnsafe<unknown[]>(
              `SELECT 1 FROM market_holidays WHERE source = 'tentative-2027-unconfirmed' LIMIT 1`
            );
            if (tentative.length > 0) {
              alertCalendarCoverage('tentative', `2027 holidays are TENTATIVE (unofficial guesses, not NSE's circular) — add NSE's official 2027 list to HolidaycalenderData.csv.`);
            }
          }
        }
      }
    } catch {
      // table may not exist yet — seeding below creates it
    }
    if (verdict == null) {
      const map = await syncHolidays();
      if (map.size === 0) return false; // unseedable — fail closed, no cache
      verdict = !map.has(date) && calendarCoversDate(map.keys(), date);
    }
    host.__verifiedTradingDay = { date, verdict };
    return verdict;
  } catch {
    return false; // transient DB error — fail closed, no cache
  }
}

/** Official NSE holiday dates (tentative rows excluded — they prove nothing).
 * Empty on any error, which only makes "is this the previous session?" checks stricter. */
export async function loadOfficialHolidayDates(): Promise<Set<string>> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ date: string }[]>(
      `SELECT date FROM market_holidays WHERE source != 'tentative-2027-unconfirmed'`
    );
    return new Set(rows.map((r) => String(r.date)));
  } catch {
    return new Set();
  }
}

async function ensureHolidayTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS market_holidays (
      date TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      detected_at TEXT NOT NULL
    )
  `);
  // Older table versions lack the occasion column — add it idempotently.
  try {
    await prisma.$executeRawUnsafe('ALTER TABLE market_holidays ADD COLUMN occasion TEXT');
  } catch {
    // column already exists
  }
}

function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function* eachDate(from: string, to: string): Generator<string> {
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    yield d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

/** Parse the official NSE CSV: rows like "1","26/2/2025 ","Wednesday","Mahashivratri". */
function parseOfficialCsv(): HolidayEntry[] {
  if (!existsSync(OFFICIAL_CSV)) return [];
  const out: HolidayEntry[] = [];
  for (const line of readFileSync(OFFICIAL_CSV, 'utf8').split(/\r?\n/)) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1].trim());
    if (fields.length < 4) continue;
    const m = fields[1].match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) continue; // header, footnotes, blank rows
    const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    out.push({ date: iso, occasion: fields[3] || null });
  }
  return out;
}

/** All dates the market demonstrably traded (any symbol, either source). */
async function getMarketTradingDays(): Promise<Set<string>> {
  const eq = (await queryRows('SELECT DISTINCT date FROM backtest_equity')) as { date: string }[];
  const days = new Set(eq.map((r) => r.date));
  try {
    const bhav = await prisma.$queryRawUnsafe<{ date: string }[]>('SELECT DISTINCT date FROM bhavcopy_days');
    for (const r of bhav) days.add(r.date);
  } catch {
    // bhavcopy table may not exist in a fresh DB — equity coverage alone is fine
  }
  return days;
}

const esc = (s: string) => s.replace(/'/g, "''");

/**
 * Sync `market_holidays` from the official CSV (the only holiday source) and
 * return the holiday map (date → occasion). Any non-official rows from older
 * versions of this table are removed.
 */
export async function syncHolidays(): Promise<Map<string, string | null>> {
  await ensureHolidayTable();
  const now = new Date().toISOString();

  const official = parseOfficialCsv();
  const officialDates = new Set(official.map((h) => h.date));
  const officialYears = new Set(official.map((h) => h.date.slice(0, 4)));
  // Tentative next-year rows only while the official CSV has no rows for
  // that year; once the circular lands in the CSV they vanish on next sync.
  const tentative = TENTATIVE_HOLIDAYS_2027.filter(
    (h) => !officialYears.has(h.date.slice(0, 4)) && !officialDates.has(h.date)
  );
  for (const h of tentative) {
    await prisma.$executeRawUnsafe(
      `INSERT OR REPLACE INTO market_holidays (date, source, detected_at, occasion)
       VALUES ('${h.date}', 'tentative-2027-unconfirmed', '${now}', ${h.occasion ? `'${esc(h.occasion)}'` : 'NULL'})`,
    );
  }
  for (const h of official) {
    await prisma.$executeRawUnsafe(
      `INSERT OR REPLACE INTO market_holidays (date, source, detected_at, occasion)
       VALUES ('${h.date}', 'nse-official-csv', '${now}', ${h.occasion ? `'${esc(h.occasion)}'` : 'NULL'})`,
    );
  }
  // Official + tentative only — purge anything else (derived rows, and
  // tentative rows superseded by an official year).
  await prisma.$executeRawUnsafe(
    tentative.length > 0
      ? `DELETE FROM market_holidays WHERE source NOT IN ('nse-official-csv', 'tentative-2027-unconfirmed')`
      : `DELETE FROM market_holidays WHERE source != 'nse-official-csv'`
  );

  const all = await prisma.$queryRawUnsafe<{ date: string; occasion: string | null }[]>(
    'SELECT date, occasion FROM market_holidays',
  );
  return new Map(all.map((r) => [r.date, r.occasion]));
}

export interface MarketCalendarSummary {
  holidays: { date: string; weekday: string; occasion: string | null; source: string }[];
  /** Weekend dates with observed trading data (e.g. Budget-day sessions). */
  specialWeekendSessions: { date: string; weekday: string }[];
  /** Range of observed market data (candles + bhavcopy). */
  dataCoverage: { from: string; to: string; tradingDays: number } | null;
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function weekdayName(date: string): string {
  return WEEKDAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

/** Full calendar for the Market Holidays page: official list + observed special sessions. */
export async function getMarketCalendar(): Promise<MarketCalendarSummary> {
  await syncHolidays();
  const rows = await prisma.$queryRawUnsafe<{ date: string; occasion: string | null; source: string }[]>(
    'SELECT date, occasion, source FROM market_holidays ORDER BY date',
  );
  const trading = await getMarketTradingDays();
  const sorted = [...trading].sort();

  return {
    holidays: rows.map((r) => ({ date: r.date, weekday: weekdayName(r.date), occasion: r.occasion, source: r.source })),
    specialWeekendSessions: sorted.filter(isWeekend).map((d) => ({ date: d, weekday: weekdayName(d) })),
    dataCoverage: sorted.length
      ? { from: sorted[0], to: sorted[sorted.length - 1], tradingDays: sorted.length }
      : null,
  };
}

/**
 * Classify every calendar day spanned by a symbol's session window:
 * weekend / official holiday / symbol data gap / special weekend session /
 * no-data day (unlabeled).
 */
export async function analyzeWindow(symbolSessions: string[]): Promise<WindowCalendar | null> {
  if (symbolSessions.length === 0) return null;
  const sorted = [...symbolSessions].sort();
  const spanFrom = sorted[0];
  const spanTo = sorted[sorted.length - 1];
  const sessionSet = new Set(sorted);

  const holidayMap = await syncHolidays();
  const marketDays = await getMarketTradingDays();

  let weekendsSkipped = 0;
  const holidays: HolidayEntry[] = [];
  const symbolGaps: string[] = [];
  const specialSessions: string[] = [];
  const noDataDays: string[] = [];

  for (const d of eachDate(spanFrom, spanTo)) {
    if (sessionSet.has(d)) {
      if (isWeekend(d)) specialSessions.push(d);
      continue;
    }
    if (holidayMap.has(d)) {
      // Official holiday — even if the market saw a brief special session
      // (Muhurat), this symbol didn't trade it.
      holidays.push({ date: d, occasion: holidayMap.get(d) ?? null });
    } else if (isWeekend(d)) {
      if (marketDays.has(d)) {
        symbolGaps.push(d); // market traded this weekend day; symbol missing
      } else {
        weekendsSkipped++;
      }
    } else if (marketDays.has(d)) {
      symbolGaps.push(d);
    } else {
      // Weekday, nothing traded anywhere, not on the official list. We don't
      // invent a holiday — report it plainly as a no-data day.
      noDataDays.push(d);
    }
  }

  return {
    sessions: sorted.length,
    spanFrom,
    spanTo,
    weekendsSkipped,
    holidays,
    symbolGaps,
    specialSessions,
    noDataDays,
  };
}
