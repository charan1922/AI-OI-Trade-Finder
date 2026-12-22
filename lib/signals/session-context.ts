/**
 * Session context — opening range (9:15–9:45 IST) + day high/low derived from a
 * 5-min bar series. The R-Factor breakout factor's reference levels.
 *
 * Moved out of the retired intraday-candles store: bars now come from the Fyers
 * recorder (lib/fyers/candle-store.ts), but the derivation is source-agnostic —
 * anything with bucketTs/high/low works.
 */

/** Minimal bar shape needed to derive the session context. */
export interface SessionBar {
  /** Bar-START epoch seconds. */
  bucketTs: number;
  high: number;
  low: number;
}

/** IST minute-of-day for an epoch-second bar start (timestamps are UTC). */
function istMinuteOfDay(bucketTs: number): number {
  const istSec = bucketTs + 5.5 * 3600;
  return Math.floor((((istSec % 86400) + 86400) % 86400) / 60);
}

/** Opening-range (9:15–9:45 IST) high/low + session high/low — the R-Factor breakout reference. */
export interface SessionContext {
  openRangeHigh: number | null;
  openRangeLow: number | null;
  openRangeComplete: boolean;
  /** 15-min opening range (09:15–09:30) — the TF selector's breakout reference
   *  (operator, 2026-10-08). The 30-min range above keeps feeding stops, App
   *  R-Factor and spot plans unchanged. */
  openRange15High: number | null;
  openRange15Low: number | null;
  openRange15Complete: boolean;
  dayHigh: number | null;
  dayLow: number | null;
}

const OPEN_MIN = 9 * 60 + 15; // 555
const ENTRY_MIN = 9 * 60 + 45; // 585
const OR15_END_MIN = 9 * 60 + 30; // 570

/** Derive the opening range + day high/low from a 5-min series. */
export function deriveSessionContext(bars: SessionBar[]): SessionContext {
  let orH: number | null = null;
  let orL: number | null = null;
  let or15H: number | null = null;
  let or15L: number | null = null;
  let dH: number | null = null;
  let dL: number | null = null;
  const orBuckets = new Set<number>();
  const or15Buckets = new Set<number>();
  for (const b of bars) {
    if (!(b.high > 0) || !(b.low > 0)) continue;
    dH = dH === null ? b.high : Math.max(dH, b.high);
    dL = dL === null ? b.low : Math.min(dL, b.low);
    const m = istMinuteOfDay(b.bucketTs);
    if (m >= OPEN_MIN && m < ENTRY_MIN) {
      orH = orH === null ? b.high : Math.max(orH, b.high);
      orL = orL === null ? b.low : Math.min(orL, b.low);
      orBuckets.add(m);
    }
    if (m >= OPEN_MIN && m < OR15_END_MIN) {
      or15H = or15H === null ? b.high : Math.max(or15H, b.high);
      or15L = or15L === null ? b.low : Math.min(or15L, b.low);
      or15Buckets.add(m);
    }
  }
  // Complete means EVERY 5-min bucket of the range is present (audit
  // 2026-12-22: any bar >=09:40 used to mark a partial range final, so a
  // recorder gap produced a too-narrow range and false breakouts).
  const allBuckets = (from: number, to: number, seen: Set<number>) => {
    for (let m = from; m < to; m += 5) if (!seen.has(m)) return false;
    return true;
  };
  const openRangeComplete = orH !== null && allBuckets(OPEN_MIN, ENTRY_MIN, orBuckets);
  const openRange15Complete = or15H !== null && allBuckets(OPEN_MIN, OR15_END_MIN, or15Buckets);
  return {
    openRangeHigh: orH,
    openRangeLow: orL,
    openRangeComplete,
    openRange15High: or15H,
    openRange15Low: or15L,
    openRange15Complete,
    dayHigh: dH,
    dayLow: dL,
  };
}
