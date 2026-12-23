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
/** Index of bar containing/containing-after epoch ms, clamped to chart range. */
export function barIndexAtMs(bars: ChartBar[], ms: number): number {
  if (!bars.length) return 0;
  const sec = ms / 1000; const idx = bars.findIndex((b) => b.bucketTs + 300 > sec);
  return idx === -1 ? bars.length - 1 : idx;
}
