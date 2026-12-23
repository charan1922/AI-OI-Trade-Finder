/** Pure chart math for the in-app live 5-min chart. No fabrication:
 * VWAP is null when volume is absent; stale is measured, not guessed. */
export interface ChartBar { bucketTs: number; open: number; high: number; low: number; close: number; volume: number; atp?: number | null }
export function vwapSeries(bars: ChartBar[]): (number | null)[] {
  let pv = 0, vol = 0;
  return bars.map((b) => {
    const tp = (b.high + b.low + b.close) / 3;
    if (b.volume > 0 && tp > 0) { pv += tp * b.volume; vol += b.volume; }
    return vol > 0 ? pv / vol : null;
  });
}
export function latestAtp(bars: ChartBar[]): number | null {
  for (let i = bars.length - 1; i >= 0; i--) { const a = bars[i].atp; if (a != null && a > 0) return a; }
  return null;
}
/** Stale if last bar start is >10 min behind now during market hours (2 cycles). */
export function staleInfo(bars: ChartBar[], nowMs: number): { lastBarTs: number | null; ageMin: number | null; stale: boolean } {
  if (!bars.length) return { lastBarTs: null, ageMin: null, stale: true };
  const last = bars[bars.length - 1].bucketTs;
  const ageMin = (nowMs / 1000 - last) / 60;
  return { lastBarTs: last, ageMin, stale: ageMin > 10 };
}
export function istTime(bucketTs: number): string {
  return new Date(bucketTs * 1000).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
}

/** EMA seeded with SMA of first `period` closes; null before that (never fabricated). */
export function emaSeries(bars: ChartBar[], period: number): (number | null)[] {
  if (period < 1) return bars.map(() => null);
  const k = 2 / (period + 1); let ema: number | null = null; let seed = 0;
  return bars.map((b, i) => {
    if (i < period - 1) { seed += b.close; return null; }
    if (ema == null) { seed += b.close; ema = seed / period; return ema; }
    ema = b.close * k + ema * (1 - k); return ema;
  });
}
export function dayHighLow(bars: ChartBar[]): { high: number | null; low: number | null } {
  if (!bars.length) return { high: null, low: null };
  return { high: Math.max(...bars.map((b) => b.high)), low: Math.min(...bars.map((b) => b.low)) };
}
export interface PrevLevels { previousClose: number | null; previousHigh: number | null; previousLow: number | null }
export interface DatedPrevLevels extends PrevLevels { date: string | null; source: 'bhavcopy' | 'recorded' | null }
/** True when `candidate` (YYYY-MM-DD) is the trading session immediately
 * before `today`: earlier, at most 14 days back, and every day strictly
 * between them is a weekend or an official NSE holiday. An unlisted weekday
 * in between is a session we have no row for, so the candidate is NOT
 * yesterday (fails closed). */
export function isPreviousSession(candidate: string | null, today: string, holidays: ReadonlySet<string>): boolean {
  if (!candidate) return false;
  const DAY = 86_400_000;
  const c = Date.parse(`${candidate}T00:00:00Z`), t = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(c) || !Number.isFinite(t) || c >= t || t - c > 14 * DAY) return false;
  for (let ms = c + DAY; ms < t; ms += DAY) {
    const d = new Date(ms);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    if (holidays.has(d.toISOString().slice(0, 10))) continue;
    return false;
  }
  return true;
}
/** Choose the chart's prev-session levels. Bhavcopy (the /live board's own
 * basis) wins: recorded Fyers bars are recorder-priority-limited, so the last
 * RECORDED session can be older than the previous trading session, which
 * fakes the header day-% (DIXON/PHOENIXLTD 2026-12-23: chart % disagreed
 * with board+TradeFinder all morning, capping every 9/9 score). Recorded
 * levels are only a fallback. EITHER source is used only when its date is
 * the session right before `today` (isPreviousSession): a dated label did
 * not stop an old day driving the header % (DIXON's newest recorded EQ day
 * on 2026-12-23 was 2026-12-09), so an older day is hidden, never shown. */
export function choosePrevLevels(
  bhav: { close: number | null; high: number | null; low: number | null; date: string | null } | null,
  recorded: { close: number | null; high: number | null; low: number | null; date: string | null },
  session: { today: string; holidays: ReadonlySet<string> },
): DatedPrevLevels {
  const isPrev = (d: string | null) => isPreviousSession(d, session.today, session.holidays);
  if (bhav && bhav.close != null && bhav.close > 0 && isPrev(bhav.date)) {
    return { previousClose: bhav.close, previousHigh: bhav.high, previousLow: bhav.low, date: bhav.date, source: 'bhavcopy' };
  }
  if (recorded.close != null && recorded.close > 0 && isPrev(recorded.date)) {
    return { previousClose: recorded.close, previousHigh: recorded.high, previousLow: recorded.low, date: recorded.date, source: 'recorded' };
  }
  return { previousClose: null, previousHigh: null, previousLow: null, date: null, source: null };
}
/** Sanity-guard prev-session levels against today's bars. A split/bonus can
 * leave prev close/high/low unadjusted (BOSCHLTD 2026-12-23: prev 54735 vs
 * today ~2910), which squashes the y-axis and fakes a -94% header. Any level
 * more than 3x or less than 1/3 of the last close is hidden (null) and
 * flagged unadjusted; sane levels pass through untouched. No bars = no
 * reference to judge against, levels pass through (chart renders empty). */
export function sanePrevLevels(bars: ChartBar[], prev: PrevLevels): PrevLevels & { unadjusted: boolean } {
  const ref = bars.at(-1)?.close;
  if (!ref || !(ref > 0)) return { ...prev, unadjusted: false };
  let unadjusted = false;
  const guard = (v: number | null | undefined): number | null => {
    if (v == null || !(v > 0) || !Number.isFinite(v)) return null;
    const ratio = v / ref;
    if (ratio > 3 || ratio < 1 / 3) { unadjusted = true; return null; }
    return v;
  };
  return { previousClose: guard(prev.previousClose), previousHigh: guard(prev.previousHigh), previousLow: guard(prev.previousLow), unadjusted };
}
/** Index of bar containing/containing-after epoch ms, clamped to chart range. */
export function barIndexAtMs(bars: ChartBar[], ms: number): number {
  if (!bars.length) return 0;
  const sec = ms / 1000; const idx = bars.findIndex((b) => b.bucketTs + 300 > sec);
  return idx === -1 ? bars.length - 1 : idx;
}
